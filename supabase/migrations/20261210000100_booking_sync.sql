-- ATELIER NOIR: shared booking database
-- Apply this migration in Supabase SQL Editor.
-- Public clients can create bookings only through create_public_booking().
-- Master access is restricted to users explicitly listed in studio_admins.

create extension if not exists pgcrypto;

create table if not exists public.studio_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.studio_services (
  id text primary key,
  title text not null check (char_length(title) between 1 and 160),
  category text not null default 'Услуга',
  duration_minutes integer not null check (duration_minutes between 5 and 600),
  price_rub integer not null check (price_rub between 0 and 1000000),
  is_active boolean not null default true,
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.booking_slots (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null unique,
  is_open boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.bookings (
  id uuid primary key default gen_random_uuid(),
  booking_code text not null unique,
  slot_id uuid not null references public.booking_slots(id) on delete restrict,
  client_name text not null check (char_length(client_name) between 2 and 100),
  client_phone text not null check (char_length(regexp_replace(client_phone, '[^0-9]', '', 'g')) between 10 and 15),
  client_messenger text not null default '' check (char_length(client_messenger) <= 120),
  client_comment text not null default '' check (char_length(client_comment) <= 1500),
  service_snapshot jsonb not null check (jsonb_typeof(service_snapshot) = 'array'),
  total_price_rub integer not null check (total_price_rub >= 0),
  duration_minutes integer not null check (duration_minutes between 5 and 7200),
  photo_path text,
  status text not null default 'confirmed'
    check (status in ('confirmed', 'rescheduled', 'cancelled', 'completed')),
  master_note text not null default '' check (char_length(master_note) <= 1500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A slot can have only one non-cancelled booking, even under concurrent requests.
create unique index if not exists bookings_one_active_booking_per_slot
  on public.bookings(slot_id)
  where status <> 'cancelled';

create index if not exists booking_slots_starts_at_idx
  on public.booking_slots(starts_at);

create index if not exists bookings_created_at_idx
  on public.bookings(created_at desc);

alter table public.studio_admins enable row level security;
alter table public.studio_services enable row level security;
alter table public.booking_slots enable row level security;
alter table public.bookings enable row level security;

-- Admin membership is provisioned manually by the project owner in SQL Editor.
create policy "Admins can read their own membership"
  on public.studio_admins for select to authenticated
  using (user_id = auth.uid());

create policy "Public can read active services"
  on public.studio_services for select to anon, authenticated
  using (is_active = true);

create policy "Admins can manage services"
  on public.studio_services for all to authenticated
  using (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()));

create policy "Admins can manage slots"
  on public.booking_slots for all to authenticated
  using (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()));

create policy "Admins can read bookings"
  on public.bookings for select to authenticated
  using (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()));

create policy "Admins can update bookings"
  on public.bookings for update to authenticated
  using (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.studio_admins a where a.user_id = auth.uid()));

grant select on public.studio_services to anon, authenticated;
grant select, insert, update, delete on public.studio_services to authenticated;
grant select, insert, update, delete on public.booking_slots to authenticated;
grant select, update on public.bookings to authenticated;
grant select on public.studio_admins to authenticated;

-- Public availability endpoint. It never exposes client or booking data.
create or replace function public.get_public_slots(p_from timestamptz, p_to timestamptz)
returns table(id uuid, starts_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.starts_at
  from public.booking_slots s
  where s.is_open = true
    and s.starts_at >= p_from
    and s.starts_at < p_to
    and s.starts_at > now()
    and not exists (
      select 1 from public.bookings b
      where b.slot_id = s.id and b.status <> 'cancelled'
    )
  order by s.starts_at;
$$;

revoke all on function public.get_public_slots(timestamptz, timestamptz) from public;
grant execute on function public.get_public_slots(timestamptz, timestamptz) to service_role;

-- Atomic booking creation: validate active services and lock the selected slot.
create or replace function public.create_public_booking(
  p_slot_id uuid,
  p_client_name text,
  p_client_phone text,
  p_client_messenger text default '',
  p_client_comment text default '',
  p_service_ids text[] default '{}',
  p_photo_path text default null
)
returns table(id uuid, booking_code text, starts_at timestamptz, total_price_rub integer, duration_minutes integer, service_snapshot jsonb)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_slot public.booking_slots%rowtype;
  v_name text := btrim(coalesce(p_client_name, ''));
  v_phone text := btrim(coalesce(p_client_phone, ''));
  v_messenger text := btrim(coalesce(p_client_messenger, ''));
  v_comment text := btrim(coalesce(p_client_comment, ''));
  v_services jsonb;
  v_total integer;
  v_duration integer;
  v_id uuid;
  v_code text;
  v_count integer;
begin
  if char_length(v_name) < 2 or char_length(v_name) > 100 then
    raise exception 'Введите корректное имя';
  end if;
  if char_length(regexp_replace(v_phone, '[^0-9]', '', 'g')) not between 10 and 15 then
    raise exception 'Введите корректный номер телефона';
  end if;
  if char_length(v_messenger) > 120 or char_length(v_comment) > 1500 then
    raise exception 'Слишком длинное поле';
  end if;
  if p_slot_id is null then
    raise exception 'Выберите время записи';
  end if;
  if coalesce(array_length(p_service_ids, 1), 0) not between 1 and 12 then
    raise exception 'Выберите услуги';
  end if;

  select * into v_slot
  from public.booking_slots
  where booking_slots.id = p_slot_id
  for update;

  if not found or not v_slot.is_open or v_slot.starts_at <= now() then
    raise exception 'Это время больше недоступно';
  end if;

  select count(distinct x) into v_count from unnest(p_service_ids) x;
  if v_count <> cardinality(p_service_ids) then
    raise exception 'Повторяющиеся услуги в заказе';
  end if;

  select
    jsonb_agg(jsonb_build_object(
      'id', s.id,
      'title', s.title,
      'price', s.price_rub,
      'duration', s.duration_minutes
    ) order by s.sort_order, s.title),
    coalesce(sum(s.price_rub), 0)::integer,
    coalesce(sum(s.duration_minutes), 0)::integer,
    count(*)
  into v_services, v_total, v_duration, v_count
  from public.studio_services s
  where s.id = any(p_service_ids) and s.is_active = true;

  if v_count <> cardinality(p_service_ids) then
    raise exception 'Одна из выбранных услуг больше недоступна';
  end if;

  if exists (
    select 1 from public.bookings b
    where b.slot_id = p_slot_id and b.status <> 'cancelled'
  ) then
    raise exception 'Это время уже занято. Выберите другой слот';
  end if;

  v_id := gen_random_uuid();
  v_code := 'AN-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));

  insert into public.bookings (
    id, booking_code, slot_id, client_name, client_phone,
    client_messenger, client_comment, service_snapshot,
    total_price_rub, duration_minutes, photo_path
  ) values (
    v_id, v_code, p_slot_id, v_name, v_phone,
    v_messenger, v_comment, v_services,
    v_total, v_duration, nullif(p_photo_path, '')
  );

  return query
    select v_id, v_code, v_slot.starts_at, v_total, v_duration, v_services;
end;
$$;

revoke all on function public.create_public_booking(uuid, text, text, text, text, text[], text) from public;
grant execute on function public.create_public_booking(uuid, text, text, text, text, text[], text) to service_role;


-- Private booking status lookup. The Edge Function validates/rate-limits requests
-- and calls this function with its server-side service role.
create or replace function public.get_public_booking_status(p_booking_code text, p_phone text)
returns table(
  booking_code text,
  status text,
  starts_at timestamptz,
  service_snapshot jsonb,
  total_price_rub integer,
  duration_minutes integer,
  master_note text
)
language sql
stable
security definer
set search_path = ''
as $$
  select b.booking_code, b.status, s.starts_at, b.service_snapshot,
         b.total_price_rub, b.duration_minutes, b.master_note
  from public.bookings b
  join public.booking_slots s on s.id = b.slot_id
  where upper(b.booking_code) = upper(btrim(coalesce(p_booking_code, '')))
    and regexp_replace(b.client_phone, '[^0-9]', '', 'g') =
        regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g')
    and char_length(regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g')) between 10 and 15
  limit 1;
$$;

revoke all on function public.get_public_booking_status(text, text) from public, anon, authenticated;
grant execute on function public.get_public_booking_status(text, text) to service_role;

-- Server-side rate limiting. No browser role can read or mutate these counters.
create table if not exists public.booking_api_rate_limits (
  fingerprint text not null,
  action text not null check (action in ('create_booking', 'booking_status')),
  window_start timestamptz not null,
  request_count integer not null default 0 check (request_count >= 0),
  primary key (fingerprint, action, window_start)
);
alter table public.booking_api_rate_limits enable row level security;
revoke all on table public.booking_api_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on table public.booking_api_rate_limits to service_role;

create or replace function public.consume_booking_rate_limit(
  p_fingerprint text,
  p_action text,
  p_window_start timestamptz,
  p_max_requests integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_fingerprint is null or char_length(p_fingerprint) <> 64
     or p_action not in ('create_booking', 'booking_status')
     or p_window_start is null
     or p_max_requests not between 1 and 100 then
    raise exception 'Invalid rate limit parameters';
  end if;

  insert into public.booking_api_rate_limits(fingerprint, action, window_start, request_count)
  values (p_fingerprint, p_action, p_window_start, 1)
  on conflict (fingerprint, action, window_start)
  do update set request_count = public.booking_api_rate_limits.request_count + 1
  returning request_count into v_count;

  return v_count <= p_max_requests;
end;
$$;
revoke all on function public.consume_booking_rate_limit(text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.consume_booking_rate_limit(text, text, timestamptz, integer) to service_role;

-- Private bucket used by booking-api after validating the JPEG payload.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('booking-photos', 'booking-photos', false, 4194304, array['image/jpeg'])
on conflict (id) do update
set public = false,
    file_size_limit = 4194304,
    allowed_mime_types = array['image/jpeg'];

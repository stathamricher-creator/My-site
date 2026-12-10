create function public.crm_normalize_phone(p_phone text)
returns text
language sql
immutable strict
set search_path = ''
as $$
  select case
    when length(digits) = 10 then '7' || digits
    when length(digits) = 11 and left(digits, 1) = '8' then '7' || substr(digits, 2)
    when length(digits) between 11 and 15 then digits
  end
  from (select regexp_replace(p_phone, '[^0-9]', '', 'g') as digits) normalized;
$$;

create table public.studio_client_notes (
  phone_key text primary key check (phone_key ~ '^[0-9]{11,15}$'),
  note text not null check (char_length(note) <= 2000),
  revision integer not null check (revision > 0),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
alter table public.studio_client_notes enable row level security;
revoke all on public.studio_client_notes from public, anon, authenticated;
grant select, insert, update on public.studio_client_notes to service_role;
create index studio_client_notes_updated_by_idx on public.studio_client_notes (updated_by);
create index bookings_crm_phone_idx on public.bookings (public.crm_normalize_phone(client_phone));

create function public.crm_clients(p_search text default '', p_offset integer default 0)
returns table(phone text, name text, visits bigint, last_at timestamptz, next_at timestamptz)
language sql
stable security invoker
set search_path = ''
as $$
  with requests as (
    select lower(btrim(coalesce(p_search, ''))) as phrase,
           regexp_replace(coalesce(p_search, ''), '[^0-9]', '', 'g') as digits
  ), visits_by_phone as (
    select public.crm_normalize_phone(b.client_phone) as phone,
           b.client_name, b.created_at, b.id, b.status, s.starts_at
    from public.bookings b join public.booking_slots s on s.id = b.slot_id
  )
  select v.phone, (array_agg(v.client_name order by v.created_at desc, v.id))[1],
         count(*) filter (where v.status = 'completed'),
         max(v.starts_at) filter (where v.status <> 'cancelled' and v.starts_at <= now()),
         min(v.starts_at) filter (where v.status in ('confirmed', 'rescheduled') and v.starts_at > now())
  from visits_by_phone v cross join requests r
  where v.phone is not null
  group by v.phone, r.phrase, r.digits
  having r.phrase = '' or bool_or(strpos(lower(v.client_name), r.phrase) > 0)
     or (length(r.digits) >= 3 and strpos(v.phone,
        coalesce(public.crm_normalize_phone(r.digits), r.digits)) > 0)
  order by max(v.created_at) desc, v.phone
  limit 31 offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$$;

create function public.crm_client(p_phone text)
returns jsonb
language sql
stable security invoker
set search_path = ''
as $$
  with history as (
    select b.id, b.booking_code as code, b.client_name as name, s.starts_at,
           b.status, b.total_price_rub as total, b.service_snapshot as services,
           case when tg.booking_id is null then 'site' else 'telegram' end as channel
    from public.bookings b
    join public.booking_slots s on s.id = b.slot_id
    left join public.telegram_booking_links tg on tg.booking_id = b.id
    where public.crm_normalize_phone(b.client_phone) = p_phone
    order by s.starts_at desc, b.id
    limit 30
  )
  select jsonb_build_object(
    'phone', p_phone,
    'history', (select jsonb_agg(to_jsonb(h) - 'id' order by h.starts_at desc, h.id) from history h),
    'note', coalesce(n.note, ''),
    'revision', coalesce(n.revision, 0)
  )
  from (select 1 where exists(select 1 from history)) found
  left join public.studio_client_notes n on n.phone_key = p_phone;
$$;

create function public.crm_save_note(p_phone text, p_note text, p_revision integer, p_admin_id uuid)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  new_revision integer;
begin
  if not exists (select 1 from public.studio_admins where user_id = p_admin_id)
     or not exists (select 1 from public.bookings where public.crm_normalize_phone(client_phone) = p_phone) then
    return null;
  end if;
  if p_revision = 0 then
    insert into public.studio_client_notes (phone_key, note, revision, updated_by)
    values (p_phone, p_note, 1, p_admin_id)
    on conflict (phone_key) do nothing
    returning revision into new_revision;
  else
    update public.studio_client_notes
    set note = p_note, revision = revision + 1, updated_at = clock_timestamp(), updated_by = p_admin_id
    where phone_key = p_phone and revision = p_revision
    returning revision into new_revision;
  end if;
  return new_revision;
end;
$$;

revoke all on function public.crm_normalize_phone(text), public.crm_clients(text, integer),
  public.crm_client(text), public.crm_save_note(text, text, integer, uuid) from public, anon, authenticated;
grant execute on function public.crm_normalize_phone(text), public.crm_clients(text, integer),
  public.crm_client(text), public.crm_save_note(text, text, integer, uuid) to service_role;
-- Normalization is deterministic on the caller's input and reads no stored data.
grant execute on function public.crm_normalize_phone(text) to authenticated;

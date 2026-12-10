create table public.telegram_booking_drafts (
  telegram_id bigint primary key,
  flow_key text not null,
  service_ids text[] not null,
  service_id text,
  slot_id uuid references public.booking_slots(id) on delete set null,
  booking_id uuid references public.bookings(id) on delete set null,
  expires_at timestamptz not null default (now() + interval '15 minutes')
);

create table public.telegram_booking_links (
  booking_id uuid primary key references public.bookings(id) on delete cascade,
  telegram_id bigint not null
);

create index telegram_booking_links_user_idx on public.telegram_booking_links (telegram_id);

alter table public.telegram_booking_drafts enable row level security;
alter table public.telegram_booking_links enable row level security;
revoke all on public.telegram_booking_drafts, public.telegram_booking_links from public, anon, authenticated;
grant select, insert, update, delete on public.telegram_booking_drafts to service_role;
grant select, insert on public.telegram_booking_links to service_role;

create function public.confirm_telegram_booking(p_telegram_id bigint, p_name text, p_phone text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  draft public.telegram_booking_drafts%rowtype;
  booking record;
begin
  select * into draft
  from public.telegram_booking_drafts
  where telegram_id = p_telegram_id
  for update;

  if not found or draft.expires_at <= pg_catalog.clock_timestamp() or draft.slot_id is null or draft.service_id is null then
    return pg_catalog.jsonb_build_object('status', 'expired');
  end if;

  if draft.booking_id is not null then
    select b.id, b.booking_code, b.total_price_rub, s.starts_at into booking
    from public.bookings b join public.booking_slots s on s.id = b.slot_id
    where b.id = draft.booking_id;
  else
    begin
      select * into booking from public.create_public_booking(
        draft.slot_id, p_name, p_phone, '', '', array[draft.service_id], null
      );
    exception when raise_exception then
      return pg_catalog.jsonb_build_object('status', 'unavailable');
    end;

    insert into public.telegram_booking_links (booking_id, telegram_id)
    values (booking.id, p_telegram_id);

    update public.telegram_booking_drafts
    set booking_id = booking.id
    where telegram_id = p_telegram_id;
  end if;

  return pg_catalog.jsonb_build_object(
    'status', 'booked',
    'code', booking.booking_code,
    'starts_at', booking.starts_at,
    'total_price_rub', booking.total_price_rub
  );
end;
$$;

revoke all on function public.confirm_telegram_booking(bigint, text, text) from public, anon, authenticated;
grant execute on function public.confirm_telegram_booking(bigint, text, text) to service_role;

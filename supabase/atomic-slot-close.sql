create function public.admin_close_booking_slot(p_admin_user_id uuid, p_slot_id uuid)
returns text
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_is_open boolean;
begin
  if not exists (
    select 1 from public.studio_admins where user_id = p_admin_user_id
  ) then
    return 'forbidden';
  end if;

  -- Booking creation and rescheduling take the same transaction lock before reading slots.
  perform pg_catalog.pg_advisory_xact_lock(731842, 1);

  select is_open into v_is_open
  from public.booking_slots
  where id = p_slot_id
  for update;

  if not found then return 'missing'; end if;
  if not v_is_open then return 'closed'; end if;

  if exists (
    select 1 from public.bookings
    where slot_id = p_slot_id and status <> 'cancelled'
  ) then
    return 'occupied';
  end if;

  update public.booking_slots set is_open = false where id = p_slot_id;
  return 'closed';
end;
$function$;

revoke all on function public.admin_close_booking_slot(uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_close_booking_slot(uuid, uuid) to service_role;

-- Route changes to existing bookings and slots through the server operations.
revoke update on public.bookings, public.booking_slots from authenticated;

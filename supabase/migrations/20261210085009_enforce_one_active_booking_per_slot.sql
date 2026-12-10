CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_active_booking_per_slot
ON public.bookings (slot_id)
WHERE status <> 'cancelled';

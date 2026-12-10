-- Add server-side rate limiting and atomic master booking updates.
CREATE TABLE IF NOT EXISTS public.booking_api_rate_limits (
  fingerprint text NOT NULL,
  action text NOT NULL CHECK (action IN ('create_booking','booking_status')),
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  PRIMARY KEY (fingerprint, action, window_start)
);
ALTER TABLE public.booking_api_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_api_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.booking_api_rate_limits TO service_role;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='booking_api_rate_limits'
      AND policyname='Service role manages booking rate limits'
  ) THEN
    CREATE POLICY "Service role manages booking rate limits"
      ON public.booking_api_rate_limits FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.consume_booking_rate_limit(
  p_fingerprint text, p_action text, p_window_start timestamptz, p_max_requests integer
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_count integer;
BEGIN
  IF p_fingerprint IS NULL OR pg_catalog.char_length(p_fingerprint) <> 64
     OR p_action NOT IN ('create_booking','booking_status')
     OR p_window_start IS NULL OR p_max_requests NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid rate limit parameters';
  END IF;
  INSERT INTO public.booking_api_rate_limits(fingerprint,action,window_start,request_count)
  VALUES (p_fingerprint,p_action,p_window_start,1)
  ON CONFLICT (fingerprint,action,window_start)
  DO UPDATE SET request_count=public.booking_api_rate_limits.request_count+1
  RETURNING request_count INTO v_count;
  RETURN v_count <= p_max_requests;
END;
$function$;
REVOKE ALL ON FUNCTION public.consume_booking_rate_limit(text,text,timestamptz,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_booking_rate_limit(text,text,timestamptz,integer) TO service_role;

CREATE OR REPLACE FUNCTION public.get_public_booking_status(p_booking_code text,p_phone text)
RETURNS TABLE(
  booking_code text,status text,starts_at timestamptz,service_snapshot jsonb,
  total_price_rub integer,duration_minutes integer,master_note text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $function$
  SELECT b.booking_code,b.status,s.starts_at,b.service_snapshot,
         b.total_price_rub,b.duration_minutes,b.master_note
  FROM public.bookings AS b
  JOIN public.booking_slots AS s ON s.id=b.slot_id
  WHERE pg_catalog.upper(b.booking_code)=pg_catalog.upper(pg_catalog.btrim(coalesce(p_booking_code,'')))
    AND pg_catalog.regexp_replace(b.client_phone,'[^0-9]','','g')=
        pg_catalog.regexp_replace(coalesce(p_phone,''),'[^0-9]','','g')
    AND pg_catalog.char_length(pg_catalog.regexp_replace(coalesce(p_phone,''),'[^0-9]','','g')) BETWEEN 10 AND 15
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.get_public_booking_status(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_booking_status(text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_update_booking(
  p_admin_user_id uuid,p_booking_id uuid,p_action text,
  p_target_slot_id uuid DEFAULT NULL,p_note text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_booking public.bookings%rowtype; v_slot public.booking_slots%rowtype;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.studio_admins a WHERE a.user_id=p_admin_user_id) THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;
  SELECT * INTO v_booking FROM public.bookings b WHERE b.id=p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Booking not found'; END IF;

  IF p_action='complete' THEN
    UPDATE public.bookings SET status='completed',updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSIF p_action='cancel' THEN
    UPDATE public.bookings SET status='cancelled',
      master_note=pg_catalog.left(pg_catalog.btrim(coalesce(p_note,'')),1500),
      updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSIF p_action='reschedule' THEN
    IF p_target_slot_id IS NULL THEN RAISE EXCEPTION 'Choose a new time'; END IF;
    SELECT * INTO v_slot FROM public.booking_slots s WHERE s.id=p_target_slot_id FOR UPDATE;
    IF NOT FOUND OR NOT v_slot.is_open OR v_slot.starts_at<=pg_catalog.now() THEN
      RAISE EXCEPTION 'New time is not available';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.bookings b
      WHERE b.slot_id=p_target_slot_id AND b.status<>'cancelled' AND b.id<>p_booking_id
    ) THEN RAISE EXCEPTION 'New time is already booked'; END IF;
    UPDATE public.bookings SET slot_id=p_target_slot_id,status='rescheduled',
      master_note=pg_catalog.left(pg_catalog.btrim(coalesce(p_note,'')),1500),
      updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSE
    RAISE EXCEPTION 'Unsupported booking action';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_update_booking(uuid,uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_booking(uuid,uuid,text,uuid,text) TO service_role;

GRANT SELECT,INSERT,UPDATE,DELETE ON
  public.booking_slots,public.bookings,public.studio_admins,
  public.studio_services,public.booking_api_rate_limits
TO service_role;

REVOKE ALL ON FUNCTION public.get_public_slots(timestamptz,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_slots(timestamptz,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.create_public_booking(uuid,text,text,text,text,text[],text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_public_booking(uuid,text,text,text,text,text[],text) TO service_role;

INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
VALUES ('booking-photos','booking-photos',false,4194304,ARRAY['image/jpeg'])
ON CONFLICT (id) DO UPDATE SET public=false,file_size_limit=4194304,allowed_mime_types=ARRAY['image/jpeg'];

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='Admins can read booking photos') THEN
    CREATE POLICY "Admins can read booking photos" ON storage.objects
      FOR SELECT TO authenticated
      USING (bucket_id='booking-photos' AND EXISTS (SELECT 1 FROM public.studio_admins a WHERE a.user_id=(SELECT auth.uid())));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='Admins can delete booking photos') THEN
    CREATE POLICY "Admins can delete booking photos" ON storage.objects
      FOR DELETE TO authenticated
      USING (bucket_id='booking-photos' AND EXISTS (SELECT 1 FROM public.studio_admins a WHERE a.user_id=(SELECT auth.uid())));
  END IF;
END $$;
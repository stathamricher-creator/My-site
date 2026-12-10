-- Duration-aware availability and transaction-level protection against overlapping appointments.

CREATE OR REPLACE FUNCTION public.get_public_slots_for_duration(
  p_from timestamptz,
  p_to timestamptz,
  p_duration_minutes integer
)
RETURNS TABLE(id uuid, starts_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $function$
  SELECT s.id,s.starts_at
  FROM public.booking_slots AS s
  WHERE s.is_open=true
    AND s.starts_at>=p_from
    AND s.starts_at<p_to
    AND s.starts_at>pg_catalog.now()
    AND p_duration_minutes BETWEEN 5 AND 7200
    AND NOT EXISTS (
      SELECT 1
      FROM public.bookings AS b
      JOIN public.booking_slots AS booked_slot ON booked_slot.id=b.slot_id
      WHERE b.status<>'cancelled'
        AND booked_slot.starts_at<s.starts_at+(p_duration_minutes*interval '1 minute')
        AND booked_slot.starts_at+(b.duration_minutes*interval '1 minute')>s.starts_at
    )
  ORDER BY s.starts_at;
$function$;
REVOKE ALL ON FUNCTION public.get_public_slots_for_duration(timestamptz,timestamptz,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_slots_for_duration(timestamptz,timestamptz,integer) TO service_role;

CREATE OR REPLACE FUNCTION public.create_public_booking(
  p_slot_id uuid,p_client_name text,p_client_phone text,
  p_client_messenger text DEFAULT '',p_client_comment text DEFAULT '',
  p_service_ids text[] DEFAULT '{}',p_photo_path text DEFAULT NULL
)
RETURNS TABLE(id uuid,booking_code text,starts_at timestamptz,total_price_rub integer,duration_minutes integer,service_snapshot jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_slot public.booking_slots%rowtype;
  v_name text:=pg_catalog.btrim(coalesce(p_client_name,''));
  v_phone text:=pg_catalog.btrim(coalesce(p_client_phone,''));
  v_messenger text:=pg_catalog.btrim(coalesce(p_client_messenger,''));
  v_comment text:=pg_catalog.btrim(coalesce(p_client_comment,''));
  v_services jsonb;
  v_total integer;
  v_duration integer;
  v_id uuid;
  v_code text;
  v_count integer;
BEGIN
  IF pg_catalog.char_length(v_name)<2 OR pg_catalog.char_length(v_name)>100 THEN RAISE EXCEPTION 'Введите корректное имя'; END IF;
  IF pg_catalog.char_length(pg_catalog.regexp_replace(v_phone,'[^0-9]','','g')) NOT BETWEEN 10 AND 15 THEN RAISE EXCEPTION 'Введите корректный номер телефона'; END IF;
  IF pg_catalog.char_length(v_messenger)>120 OR pg_catalog.char_length(v_comment)>1500 THEN RAISE EXCEPTION 'Слишком длинное поле'; END IF;
  IF p_slot_id IS NULL THEN RAISE EXCEPTION 'Выберите время записи'; END IF;
  IF coalesce(pg_catalog.array_length(p_service_ids,1),0) NOT BETWEEN 1 AND 12 THEN RAISE EXCEPTION 'Выберите услуги'; END IF;

  -- One transaction-level mutex prevents two different slots from being booked into overlapping intervals.
  PERFORM pg_catalog.pg_advisory_xact_lock(731842,1);

  SELECT * INTO v_slot FROM public.booking_slots WHERE id=p_slot_id FOR UPDATE;
  IF NOT FOUND OR NOT v_slot.is_open OR v_slot.starts_at<=pg_catalog.now() THEN RAISE EXCEPTION 'Это время больше недоступно'; END IF;

  SELECT count(DISTINCT x) INTO v_count FROM unnest(p_service_ids) AS x;
  IF v_count<>pg_catalog.cardinality(p_service_ids) THEN RAISE EXCEPTION 'Повторяющиеся услуги в заказе'; END IF;

  SELECT
    pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id',s.id,'title',s.title,'price',s.price_rub,'duration',s.duration_minutes) ORDER BY s.sort_order,s.title),
    coalesce(sum(s.price_rub),0)::integer,
    coalesce(sum(s.duration_minutes),0)::integer,
    count(*)
  INTO v_services,v_total,v_duration,v_count
  FROM public.studio_services AS s
  WHERE s.id=ANY(p_service_ids) AND s.is_active=true;

  IF v_count<>pg_catalog.cardinality(p_service_ids) THEN RAISE EXCEPTION 'Одна из выбранных услуг больше недоступна'; END IF;

  IF EXISTS (
    SELECT 1
    FROM public.bookings AS b
    JOIN public.booking_slots AS booked_slot ON booked_slot.id=b.slot_id
    WHERE b.status<>'cancelled'
      AND booked_slot.starts_at<v_slot.starts_at+(v_duration*interval '1 minute')
      AND booked_slot.starts_at+(b.duration_minutes*interval '1 minute')>v_slot.starts_at
  ) THEN RAISE EXCEPTION 'Это время пересекается с другой записью. Выберите другое окно'; END IF;

  v_id:=gen_random_uuid();
  v_code:='AN-'||pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(gen_random_uuid()::text,'-',''),1,8));
  INSERT INTO public.bookings(id,booking_code,slot_id,client_name,client_phone,client_messenger,client_comment,service_snapshot,total_price_rub,duration_minutes,photo_path)
  VALUES(v_id,v_code,p_slot_id,v_name,v_phone,v_messenger,v_comment,v_services,v_total,v_duration,nullif(p_photo_path,''));
  RETURN QUERY SELECT v_id,v_code,v_slot.starts_at,v_total,v_duration,v_services;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_public_booking(uuid,text,text,text,text,text[],text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_public_booking(uuid,text,text,text,text,text[],text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_update_booking(
  p_admin_user_id uuid,p_booking_id uuid,p_action text,
  p_target_slot_id uuid DEFAULT NULL,p_note text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_booking public.bookings%rowtype; v_slot public.booking_slots%rowtype;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.studio_admins a WHERE a.user_id=p_admin_user_id) THEN RAISE EXCEPTION 'Not authorized'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(731842,1);
  SELECT * INTO v_booking FROM public.bookings b WHERE b.id=p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Booking not found'; END IF;

  IF p_action='complete' THEN
    UPDATE public.bookings SET status='completed',updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSIF p_action='cancel' THEN
    UPDATE public.bookings SET status='cancelled',master_note=pg_catalog.left(pg_catalog.btrim(coalesce(p_note,'')),1500),updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSIF p_action='reschedule' THEN
    IF p_target_slot_id IS NULL THEN RAISE EXCEPTION 'Choose a new time'; END IF;
    SELECT * INTO v_slot FROM public.booking_slots s WHERE s.id=p_target_slot_id FOR UPDATE;
    IF NOT FOUND OR NOT v_slot.is_open OR v_slot.starts_at<=pg_catalog.now() THEN RAISE EXCEPTION 'New time is not available'; END IF;
    IF EXISTS(
      SELECT 1
      FROM public.bookings b
      JOIN public.booking_slots booked_slot ON booked_slot.id=b.slot_id
      WHERE b.status<>'cancelled' AND b.id<>p_booking_id
        AND booked_slot.starts_at<v_slot.starts_at+(v_booking.duration_minutes*interval '1 minute')
        AND booked_slot.starts_at+(b.duration_minutes*interval '1 minute')>v_slot.starts_at
    ) THEN RAISE EXCEPTION 'New time overlaps another booking'; END IF;
    UPDATE public.bookings SET slot_id=p_target_slot_id,status='rescheduled',master_note=pg_catalog.left(pg_catalog.btrim(coalesce(p_note,'')),1500),updated_at=pg_catalog.now() WHERE id=p_booking_id;
  ELSE
    RAISE EXCEPTION 'Unsupported booking action';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_update_booking(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_booking(uuid,uuid,text,uuid,text) TO service_role;
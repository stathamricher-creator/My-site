-- Non-destructive D1 migration. Existing bookings are preserved.
-- Enforce non-overlapping active bookings at the database layer.
CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_insert
BEFORE INSERT ON bookings
WHEN NEW.status IN ('confirmed','rescheduled')
BEGIN
 SELECT RAISE(ABORT,'BOOKING_OVERLAP') WHERE EXISTS (
 SELECT 1 FROM bookings b WHERE b.status IN ('confirmed','rescheduled')
 AND julianday(b.date || ' ' || b.time) < julianday(NEW.date || ' ' || NEW.time, '+' || NEW.duration || ' minutes')
 AND julianday(NEW.date || ' ' || NEW.time) < julianday(b.date || ' ' || b.time, '+' || b.duration || ' minutes')
 );
END;
CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_update
BEFORE UPDATE OF date,time,duration,status ON bookings
WHEN NEW.status IN ('confirmed','rescheduled')
BEGIN
 SELECT RAISE(ABORT,'BOOKING_OVERLAP') WHERE EXISTS (
 SELECT 1 FROM bookings b WHERE b.id <> OLD.id AND b.status IN ('confirmed','rescheduled')
 AND julianday(b.date || ' ' || b.time) < julianday(NEW.date || ' ' || NEW.time, '+' || NEW.duration || ' minutes')
 AND julianday(NEW.date || ' ' || NEW.time) < julianday(b.date || ' ' || b.time, '+' || b.duration || ' minutes')
 );
END;

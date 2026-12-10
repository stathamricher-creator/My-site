# Supabase setup — ATELIER NOIR

This branch introduces the database foundation for cross-device booking synchronization.

## What this migration creates

- `studio_services`: public active service catalog; admin-only management.
- `booking_slots`: master-managed appointment slots.
- `bookings`: private customer bookings; readable and editable only by authenticated studio admins.
- `studio_admins`: explicit allow-list of master accounts.
- `get_public_slots(from, to)`: returns only available future slots, without exposing booking data.
- `create_public_booking(...)`: validates service IDs and atomically claims a slot. A unique partial index prevents two active bookings for the same slot.

## Apply the migration

1. Create a Supabase project at https://database.new.
2. Open **SQL Editor → New query**.
3. Paste and run `supabase/migrations/20261210000100_booking_sync.sql`.
4. In **Authentication → Users**, create the master's account (email/password).
5. Copy that user's UUID and run this query in SQL Editor:

```sql
insert into public.studio_admins (user_id)
values ('PASTE_MASTER_AUTH_USER_UUID_HERE');
```

Do not add an admin user from the public website. Only provision the master account from the Supabase dashboard.

## Values needed to connect the website

From **Project Settings → API** (or the Connect dialog), copy:
- Project URL
- Publishable key (or legacy anon key)

The publishable/anon key may be used in browser code only with RLS enabled. Never put a secret/service-role key in `index.html`, GitHub, or any client-side file.

## Important implementation notes

- The existing site currently stores its state in browser storage. This migration alone does not switch the frontend to Supabase.
- The frontend integration must be completed after the project URL and publishable key are available.
- Existing demo bookings and slots in localStorage are not migrated automatically. The live slot calendar and service catalog must be seeded from the real studio settings.
- Booking photos should be uploaded to a private Storage bucket. Store only the resulting object path in `bookings.photo_path`; do not store base64 images in PostgreSQL.
- The current four-digit PIN in the HTML is not secure authentication. The master dashboard must be switched to Supabase Auth before it is exposed to real customer data.
- The RPC currently treats each selectable slot as one booking start time. If services can overrun a slot or overlap based on duration, add interval-overlap validation before launch.

## Validation checklist before production

- [ ] Run migration successfully in Supabase.
- [ ] Add the master user to `studio_admins`.
- [ ] Seed active services and future slots.
- [ ] Verify anonymous users can list active services and available slots only.
- [ ] Verify anonymous users cannot select bookings or access customer data.
- [ ] Verify two simultaneous attempts for one slot result in exactly one booking.
- [ ] Verify master sign-in and dashboard reads/updates work.
- [ ] Configure private photo storage and retention.

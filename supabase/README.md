# Supabase booking backend

This folder contains the Edge Function used by the public booking flow.

- Function: `booking-api`
- Public actions: service catalogue, open slots, create booking, booking status.
- Admin action: requires a valid Supabase Auth access token and a row in `public.studio_admins`.
- Client photos are stored in the private `booking-photos` bucket. Admins receive short-lived signed URLs.
- Availability is calculated from the selected services' combined duration. Booking creation and rescheduling serialize mutations and reject overlapping visit intervals.
- Booking creation and status lookup are rate-limited in Postgres.
- The service-role key is read only from the Edge Function environment and is never shipped to the browser.

## First master account

Create the master's user in Supabase Dashboard → Authentication → Users. Then add that user's UUID to `public.studio_admins`:

```sql
insert into public.studio_admins (user_id)
values ('AUTH_USER_UUID');
```

The public website uses only the Supabase publishable key. Never put a service-role key in `index.html`.

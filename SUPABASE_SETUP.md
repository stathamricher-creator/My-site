# Supabase setup — ATELIER NOIR

Project URL: `https://ppxaoszecieofyqiabyv.supabase.co`

## Current integration state

The shared booking database and security migrations are applied. The active public Edge Function is `booking-api`; the earlier `booking-public-api` endpoint is retired and returns HTTP 410.

Latest verified project state:
- 6 active services.
- 26 appointment slots.
- 0 customer bookings (no real customer data has been created).
- 0 Supabase Auth users and 0 allow-listed studio admins.
- RLS is enabled on all application tables.
- Anonymous users cannot select the bookings table.
- The private `booking-photos` Storage bucket exists (JPEG only, 4 MB limit).
- Supabase Security Advisor returned no security lints.

### Customer flow

The public form in `index.html`:
- Loads active services and free slots from `booking-api`.
- Uses Moscow time (`Europe/Moscow`) for the studio schedule.
- Creates bookings through the server-side RPC; prices and durations are calculated from the database, not trusted from the browser.
- Uploads compressed JPEG references to private Storage.
- Checks booking status using both the booking code and phone number.
- Stores only recent booking codes in browser storage, not a local copy of customer booking records.

The availability API recalculates free slots for the exact selected service combination and its total duration. Booking creation and rescheduling take a transaction-level advisory lock and reject any interval that overlaps an existing non-cancelled visit; a partial unique index remains as a second guard. The API rate-limits booking creation (8 attempts / 10 minutes per IP) and status lookups (25 / 10 minutes per IP).

### Master dashboard

The browser PIN login is disabled. The master modal now uses Supabase Auth email/password sign-in. After sign-in, the client checks the user's membership in `public.studio_admins`; only allow-listed accounts can read customer records and manage the studio.

The dashboard uses authenticated Supabase access with RLS for:
- listing bookings and customer details;
- reading reference photos from private Storage using short-lived signed URLs;
- managing availability slots;
- adding and deactivating services.

Booking completion, cancellation and rescheduling use the server-side `admin_update_booking` RPC through the Edge Function. Rescheduling locks the destination slot and checks it again inside the database transaction.

**The only account-provisioning step still outstanding is creating the real master Auth user and allow-listing that user.** Do not add a public admin sign-up form and do not share the password in chat.

## Master account setup

1. Open the master login modal on the site and choose **Создать аккаунт** (or create the user in Supabase Dashboard → Authentication → Users).
2. Register the trusted studio owner's email and a strong password. Confirm the email if Supabase requests it.
3. Copy the user's UUID from Authentication → Users. The signup form creates an Auth user only; it does not grant dashboard access.
4. In SQL Editor, run:

```sql
insert into public.studio_admins (user_id)
values ('PASTE_MASTER_AUTH_USER_UUID_HERE')
on conflict do nothing;
```

5. Open the site and sign in through the master login modal.

Only add a trusted studio owner account to the allow-list. The public signup button is intentionally limited to creating an ordinary Auth user; no one can access the dashboard until the owner manually adds that user's UUID to `studio_admins`. Never share the password in chat.

## Edge Function contract

Endpoint:
`POST https://ppxaoszecieofyqiabyv.supabase.co/functions/v1/booking-api`

Public browser headers:
- `apikey: <publishable key>`
- `Authorization: Bearer <publishable key>`
- `Content-Type: application/json`

Public actions:
- `{ "action": "services" }`
- `{ "action": "slots", "from": "<ISO timestamp>", "to": "<ISO timestamp>", "service_ids": ["..."] }` (the server calculates combined duration and returns only non-overlapping slots)
- `{ "action": "create", "slot_id": "<UUID>", "client_name": "...", "client_phone": "...", "client_messenger": "...", "client_comment": "...", "service_ids": ["..."], "photo_data_url": "data:image/jpeg;base64,..." }`
- `{ "action": "status", "booking_code": "AN-XXXXXXXX", "phone": "..." }`

Authenticated admin action:
- `{ "action": "admin_update_booking", "booking_id": "<UUID>", "operation": "complete|cancel|reschedule", "target_slot_id": "<UUID>", "note": "..." }`

Admin actions require a valid Supabase Auth access token and a matching `studio_admins` membership. The service-role key is stored only in Edge Function environment variables; it must never be placed in `index.html`, GitHub, or any other browser asset.

## Database and security notes

- Public clients do not have SELECT access to customer bookings.
- Public booking creation, availability lookup, and status lookup are callable only through the Edge Function using its server-side service role.
- The `booking_api_rate_limits` table is private to the service role.
- The `booking-photos` bucket is private. Only allow-listed admins can read or delete objects through Storage policies.
- The `admin_update_booking` and rate-limit RPCs are executable only by `service_role`.
- The publishable key is expected to be present in browser code; it is not a secret. Never expose the service-role/secret key.

## Release checklist

- [x] Shared database schema and RLS.
- [x] Public service catalogue and availability reads.
- [x] Atomic server-side booking creation, duration-aware overlap protection and unique slot constraint.
- [x] Public status lookup by booking code + phone.
- [x] Private photo Storage bucket and server-side upload.
- [x] Request rate limits.
- [x] Supabase Auth login UI in the master dashboard.
- [x] RLS-protected admin data reads and slot/service management.
- [x] Atomic server-side booking completion, cancellation and duration-aware rescheduling.
- [ ] Create and allow-list the real master Auth user.
- [ ] Test simultaneous booking attempts for one slot.
- [ ] Test create, lookup, cancellation, rescheduling and slot release end-to-end.
- [ ] Test private photo upload and master viewing from a real Auth account.
- [ ] Test on iOS Safari and Android Chrome.
- [ ] Verify consent, privacy policy, operator details and data-retention requirements before launch.

Until the real master account is provisioned and end-to-end tests pass, treat this as an integration-ready staging build rather than a production launch.

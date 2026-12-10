# Supabase setup — ATELIER NOIR

Project URL: `https://ppxaoszecieofyqiabyv.supabase.co`

## Current integration state

The shared database schema is present in the connected Supabase project. The public booking Edge Function is deployed as `booking-api`; the old `booking-public-api` endpoint has been retired and returns HTTP 410.

Verified project data at the latest check:
- 6 active service rows are present.
- 26 appointment slots are present.
- 0 customer bookings are present.
- 0 master accounts are allow-listed in `studio_admins`.
- RLS is enabled on all public application tables.
- The private `booking-photos` Storage bucket exists (JPEG only, 4 MB limit).
- Supabase Security Advisor returned no security lints.

The customer-facing form in `index.html` now loads services and available slots from the API, submits booking requests to the server, uploads reference photos to private Storage, and checks booking status using both booking code and phone number.

**This is not yet production-ready.** The master dashboard has not been migrated to Supabase Auth or the shared database. The old browser PIN login is intentionally disabled. Do not publish the master dashboard or accept real customer bookings until the admin flow and end-to-end tests are complete.

## Edge Function contract

Endpoint:
`POST https://ppxaoszecieofyqiabyv.supabase.co/functions/v1/booking-api`

Browser headers:
- `apikey: <publishable key>`
- `Authorization: Bearer <publishable key>`
- `Content-Type: application/json`

Supported actions:
- `{ "action": "services" }`
- `{ "action": "slots", "from": "<ISO timestamp>", "to": "<ISO timestamp>" }`
- `{ "action": "create", "slot_id": "<UUID>", "client_name": "...", "client_phone": "...", "client_messenger": "...", "client_comment": "...", "service_ids": ["..."], "photo_data_url": "data:image/jpeg;base64,..." }`
- `{ "action": "status", "booking_code": "AN-XXXXXXXX", "phone": "..." }`

The server derives price and duration from active service records. A database row lock plus a partial unique index prevents two active bookings for the same slot. The public status response does not return the master's private note. Rate limiting is applied to booking creation and status lookups.

## Master account setup (still required)

1. In Supabase Dashboard, open **Authentication → Users**.
2. Create the master's account using the master's email and a strong password.
3. Copy that user's UUID.
4. Add the UUID to the allow-list using SQL Editor:

```sql
insert into public.studio_admins (user_id)
values ('PASTE_MASTER_AUTH_USER_UUID_HERE')
on conflict do nothing;
```

Only add a trusted studio owner account. Do not expose a public admin sign-up form.

The frontend still needs a Supabase Auth sign-in flow and authenticated admin API operations for:
- listing bookings and customer details;
- changing booking status, cancellation and rescheduling;
- managing slots and service catalogue;
- reading reference photos from private Storage.

Until these are implemented and tested, the master dashboard is unavailable by design.

## Keys and security

The publishable key is safe to place in browser code when RLS and server-side validation are configured. Never put the Supabase secret/service-role key in `index.html`, GitHub, or any other client-side asset.

Customer booking data is not publicly selectable. The public API routes all privileged database operations through the server-side Edge Function. RLS is enabled on the application tables; service-role-only RPCs are not granted to `anon` or `authenticated`.

## Release checklist

- [x] Shared database schema and RLS.
- [x] Server-side service catalogue and availability reads.
- [x] Atomic server-side booking creation.
- [x] Public booking status lookup by code + phone.
- [x] Private photo Storage bucket and server-side upload.
- [x] Request rate limits.
- [ ] Create and allow-list the real master Auth user.
- [ ] Implement Supabase Auth in the master dashboard.
- [ ] Implement authenticated admin CRUD and private photo access.
- [ ] Test simultaneous booking attempts for one slot.
- [ ] Test create, lookup, cancellation, rescheduling and slot release end-to-end.
- [ ] Test on iOS Safari and Android Chrome.
- [ ] Verify consent, privacy policy and data-retention requirements before launch.

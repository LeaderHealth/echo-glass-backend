# Echo Glass Operations

This is a separate operations database and app. It does not need the storefront's Stripe
keys, Supabase service key, or Google credentials. No booking data is imported by default.

## Set up the office

1. From this fork, with Node 22 and Docker Compose installed, run `npm ci` and
   `npm run instance`. Keep `.env.instance` private and backed up. Open
   `http://localhost:8080` privately and create the owner before allowing other access.
   Use [the deployment guide](deploy.md) for HTTPS and backups; build the app from this
   checkout, not the upstream prebuilt image.
2. Create the business using **Glass & Mirrors**, United States, **America/Chicago**
   and USD. The preset is installed at creation, not by switching an existing company's
   trade. Set catalog prices before sending estimates: starter items are deliberately
   unpriced ($0). Review terms, taxes and minimum charges with the office.
3. The estimate form (`mirror-estimate`) collects dimensions, access notes and optional
   photos. Copy its link from online booking settings when ready. It creates a request,
   not a paid reservation. Quote fields carry the panel layout, finish and cutouts to jobs.
   Invite staff and assign crews on the schedule. Share the existing Client Hub links
   only after confirming each client's identity.

## Connect a staging feed before production

Use a separate staging instance and synthetic data. Do not expose the website database
through the operations app's public API or replace the operations `SUPABASE_DB_URL`.

1. Review [the export SQL](../deploy/echo-bookings.sql) against the **website** database.
   It expects the deposit-first booking schema, including the payment operation's
   `livemode` and `updated_at` fields. Run it once as the website database owner. It
   creates a login and a view in a non-API schema, not triggers or a new checkout path.
   Set the reader password privately with `\password echo_booking_reader` in psql.
   Check that this role can read the view but not the underlying tables. Keep the schema
   out of Supabase's exposed schemas. Restrict database access to the backend network.
2. In the **operations** database, confirm the destination with
   `select id, name, timezone, currency from public.companies;`. The app's normal startup
   migrations create the private import tables and function here.
3. Configure the following **only on the operations server** (Compose: `.env.instance`):
   - `ECHO_COMPANY_ID`: the intended business UUID. Do not point the same feed at a
     different company; this would copy customer data to it.
   - `ECHO_BOOKINGS_SINCE`: inclusive website **booking creation** cutoff with offset,
     for example `2026-12-11T15:00:00-06:00` (3 PM CST). Include outstanding reservations
     created earlier if they still need to sync. Keep the cutoff fixed so later payments,
     time selections and refunds on older bookings remain visible.
   - `ECHO_BOOKINGS_DB_URL`: a TLS PostgreSQL URL using **only** `echo_booking_reader`.
     Use the provider's trusted CA and direct or session-mode connection. Never use a
     database owner URL. Do not commit the URL or copy it into a browser variable.
4. Restart with `npm run instance`. With the scheduler enabled, `echo_bookings` reads
   one page of up to 100 reservations per minute, in UUID order, then loops back. With
   `CRON_SECRET` configured, an operator can also POST `/api/cron/echo_bookings` using
   the existing bearer-authenticated cron interface. Check `created`, `time_received`,
   `refunded` and `failed` in the task result. A failed row rolls back individually and
   retries on the next pass. Remove the reader URL and restart to pause sync; this does
   not erase imported records.

## What to verify

- A confirmed paid USD booking with a matching live Checkout session or live wallet
  payment becomes an active client, Texas property, one-off job, visit and paid deposit
  invoice. A pending, test-mode or mismatched payment is excluded. Contact details
  aren't proof of identity: a separate booking gets its own client. Review duplicates
  before using the office's merge tool.
- A deposit without a time appears as unscheduled. The first website time selection
  places that visit on the schedule. If dispatch already changed it, office staff with
  invoice access get a notification instead. No changes flow back to the website.
  Keep backend calendar pushes off for the storefront's Google calendar to avoid
  duplicate events. Reconcile later schedule changes with the website manually.
- The imported job price is the website's all-in amount. Create the final invoice from
  the job to deduct the deposit once. Check the draft before sending, particularly
  if minimum charges or other billing settings apply. The importer never charges a card.
- A full website refund reverses the imported payment, voids its deposit invoice and
  alerts the office. **Review the visit and any final invoice manually**; neither is
  cancelled or rewritten automatically. A refund before first import creates no job.
  Partial refunds and disputes require manual reconciliation. Payment times reflect
  the website payment operation's update time, not a separate Stripe settlement feed.

## Tests

`npm run test:db` includes the SQL lifecycle test. To run the API integration test
against a disposable local PostgreSQL cluster with `supabase/tests/prelude.sql` and all
migrations applied, set `ECHO_TEST_PGHOST` to its local host or socket directory and
`PGPORT`, `PGUSER`, `PGDATABASE` as appropriate, then run
`npm test -w @crewtavo/api -- echoBookings.test.ts`. It needs a test role able to create
roles and tables. Never run the fixture setup on either real database.

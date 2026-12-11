-- Run once on the WEBSITE database, never on the operations database.
-- Set a password separately (psql: \password echo_booking_reader). No checkout
-- triggers, writes to booking tables, or access to Stripe identifiers.
begin;
create role echo_booking_reader login noinherit;
alter role echo_booking_reader set default_transaction_read_only = on;
alter role echo_booking_reader set statement_timeout = '15s';
create schema echo_export;
revoke all on schema echo_export from public;

create view echo_export.installations with (security_barrier = true) as
select b.id, b.created_at, b.customer_name, b.customer_email, b.customer_phone,
       b.address_line1, b.address_line2, b.city, b.postal_code, b.customer_notes,
       b.starts_at, b.ends_at, b.quoted_total_cents, b.deposit_amount_cents,
       s.name as service_name, p.status as payment_status, p.updated_at as payment_at
from public.bookings b
join public.booking_services s on s.id = b.service_id
join lateral (
  select o.status, o.updated_at
  from public.booking_payment_operations o
  where o.booking_id = b.id and o.currency = 'usd'
    and o.amount_cents = b.deposit_amount_cents and o.stripe_payment_intent_id is not null
    and o.status::text = b.payment_status::text
    -- Hosted Checkout records its mode in the session id. Wallet payments
    -- have no Checkout session and require an explicit live-mode flag.
    and ((o.stripe_checkout_session_id ~ '^cs_live_[A-Za-z0-9]+$' and o.livemode is not false)
         or (o.stripe_checkout_session_id is null and o.livemode is true))
  order by o.updated_at desc
  limit 1
) p on true
where b.deposit_first is true
  and ((b.status = 'confirmed' and b.payment_status = 'paid') or b.payment_status = 'refunded')
  and b.deposit_amount_cents > 0 and b.quoted_total_cents >= b.deposit_amount_cents;

revoke all on echo_export.installations from public;
grant usage on schema echo_export to echo_booking_reader;
grant select on echo_export.installations to echo_booking_reader;
commit;

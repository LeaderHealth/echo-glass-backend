-- The server reads a page of the website's live bookings at a time. Only the
-- website's first time selection and full refund can change imported work.
create table private.echo_cursor (
  company_id uuid primary key references public.companies on delete cascade,
  after_id uuid
);

create table private.echo_installations (
  company_id uuid not null references public.companies on delete cascade,
  booking_id uuid not null,
  job_id uuid not null,
  visit_id uuid not null,
  invoice_id uuid not null,
  scheduled boolean not null,
  refunded boolean not null default false,
  primary key (company_id, booking_id)
);
-- Keep the mapping even if the office deletes work: a sync must never
-- resurrect it. Every lookup of a mapped record also checks its company.
revoke all on private.echo_cursor, private.echo_installations from public, anon, authenticated;

create function private.import_echo_installation(p_company uuid, b jsonb) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  booking uuid := (b->>'id')::uuid;
  source text := 'echo:' || booking;
  current_row private.echo_installations;
  client uuid;
  site uuid;
  job uuid;
  visit uuid;
  deposit_invoice uuid;
  title text := b->>'service_name';
  starts timestamptz := (b->>'starts_at')::timestamptz;
  ends timestamptz := (b->>'ends_at')::timestamptz;
  paid_at timestamptz := (b->>'payment_at')::timestamptz;
  deposit numeric := (b->>'deposit_amount_cents')::bigint / 100.0;
  total numeric := (b->>'quoted_total_cents')::bigint / 100.0;
begin
  -- Imported payments have already happened: no second receipt, client
  -- automation or Stripe invoice. The worker owns this transaction.
  perform set_config('crewtavo.quiet', 'on', true);
  perform pg_advisory_xact_lock(hashtextextended(source, 0));
  select * into current_row from private.echo_installations
    where company_id = p_company and booking_id = booking for update;

  if current_row.refunded then return 'unchanged'; end if;
  if b->>'payment_status' = 'refunded' then
    if current_row.job_id is null then return 'unchanged'; end if;
    -- Reverse the recorded deposit, never issue a Stripe refund. A changed
    -- invoice must be reconciled by the office, not silently overwritten.
    select i.client_id into strict client from public.invoices i
      where i.company_id = p_company and i.id = current_row.invoice_id and i.source_id = source
        and i.kind = 'deposit' and i.status = 'paid' and i.amount_paid = deposit for update;
    insert into public.payments (company_id, client_id, invoice_id, amount, method, processor, received_at, notes)
      values (p_company, client, current_row.invoice_id, -deposit, 'card', 'Echo Glass website', paid_at, 'Refunded via Stripe');
    update public.invoices set status = 'void' where company_id = p_company and id = current_row.invoice_id;
    perform private.job_notify(p_company, current_row.job_id, 'Website deposit refunded',
      'Review the installation, schedule and any final invoice before proceeding.');
    update private.echo_installations set refunded = true where company_id = p_company and booking_id = booking;
    return 'refunded';
  end if;

  if b->>'payment_status' is distinct from 'paid' or deposit is null or deposit <= 0
     or total is null or total < deposit or (starts is null) <> (ends is null) or ends <= starts then
    raise exception 'Invalid paid installation';
  end if;
  if current_row.job_id is not null then
    if current_row.scheduled or starts is null then return 'unchanged'; end if;
    -- Never move work the dispatcher has already placed or closed.
    update public.visits v set starts_at = starts, ends_at = ends, status = 'scheduled'
      where v.company_id = p_company and v.id = current_row.visit_id and v.job_id = current_row.job_id
        and v.status = 'unscheduled' and v.starts_at is null and v.scheduled_on is null
        and exists (select 1 from public.jobs j where j.company_id = p_company and j.id = v.job_id and j.status = 'active');
    if not found then
      perform private.job_notify(p_company, current_row.job_id, 'Check website installation time',
        'The customer selected ' || to_char(starts at time zone 'America/Chicago', 'Mon DD YYYY HH24:MI') ||
        ' Central after the office changed the visit. The office schedule was kept.');
    end if;
    update private.echo_installations set scheduled = true where company_id = p_company and booking_id = booking;
    return 'time_received';
  end if;

  -- Checkout contact details aren't authenticated identity. Don't attach a
  -- job to an existing portal account just because someone entered its email.
  insert into public.clients (company_id, status, display_name, email, phone, lead_source)
    values (p_company, 'active', b->>'customer_name', b->>'customer_email', b->>'customer_phone', 'Echo Glass website')
    returning id into client;
  insert into public.properties (company_id, client_id, line1, line2, city, region, postal_code)
    values (p_company, client, b->>'address_line1', b->>'address_line2', b->>'city', 'TX', b->>'postal_code')
    returning id into site;
  insert into public.jobs (company_id, client_id, property_id, title, source_id, instructions)
    values (p_company, client, site, title, source, b->>'customer_notes') returning id into job;
  -- The website quote is already the all-in price.
  insert into public.job_line_items (company_id, job_id, name, unit_price, taxable)
    values (p_company, job, title, total, false);
  insert into public.visits (company_id, job_id, property_id, title, status, starts_at, ends_at)
    values (p_company, job, site, title, case when starts is null then 'unscheduled' else 'scheduled' end, starts, ends)
    returning id into visit;

  -- Native deposit invoices are deducted automatically by create_invoice_for_job.
  insert into public.invoices (company_id, client_id, job_id, source_id, kind, subject, issued_on)
    values (p_company, client, job, source, 'deposit', 'Website deposit: ' || title,
            (paid_at at time zone 'America/Chicago')::date) returning id into deposit_invoice;
  insert into public.invoice_line_items (company_id, invoice_id, name, unit_price, taxable)
    values (p_company, deposit_invoice, 'Website deposit', deposit, false);
  -- Processor-backed payments cannot be edited like manual entries. The
  -- website owns the Stripe reference and is the only place to issue a refund.
  insert into public.payments (company_id, client_id, invoice_id, amount, method, processor, received_at, notes)
    values (p_company, client, deposit_invoice, deposit, 'card', 'Echo Glass website', paid_at, 'Paid via Stripe');
  update public.invoices set status = 'paid' where company_id = p_company and id = deposit_invoice;
  insert into private.echo_installations (company_id, booking_id, job_id, visit_id, invoice_id, scheduled)
    values (p_company, booking, job, visit, deposit_invoice, starts is not null);
  return 'created';
end $$;
revoke all on function private.import_echo_installation(uuid, jsonb) from public, anon, authenticated;

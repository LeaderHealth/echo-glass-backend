-- Run on the disposable database after migrations (scripts/test-db.sh).
begin;
do $$
declare
  company uuid := gen_random_uuid();
  owner_id uuid := gen_random_uuid();
  booking jsonb := jsonb_build_object(
    'id', gen_random_uuid(), 'service_name', 'Mirror installation',
    'customer_name', 'Fixture', 'customer_email', 'fixture@example.test', 'customer_phone', '7135550101',
    'address_line1', '1 Test Street', 'city', 'Houston', 'postal_code', '77002',
    'quoted_total_cents', 54500, 'deposit_amount_cents', 27250,
    'payment_status', 'paid', 'payment_at', '2026-12-11T20:00:00Z'
  );
  installation private.echo_installations;
  final_invoice uuid;
begin
  assert not has_function_privilege('authenticated', 'private.import_echo_installation(uuid,jsonb)', 'execute');
  assert not has_table_privilege('authenticated', 'private.echo_installations', 'select');
  insert into public.companies (id, name, slug, timezone) values (company, 'Echo Test', 'test-echo', 'America/Chicago');
  insert into auth.users (id, email) values (owner_id, 'echo-owner@example.test');
  insert into public.memberships (user_id, company_id, role) values (owner_id, company, 'owner');

  assert private.import_echo_installation(company, booking || '{"payment_status":"refunded"}') = 'unchanged';
  assert private.import_echo_installation(company, booking) = 'created';
  assert private.import_echo_installation(company, booking) = 'unchanged';
  select * into strict installation from private.echo_installations where company_id = company;
  assert (select count(*) = 1 from public.clients where company_id = company);
  assert (select count(*) = 1 from public.properties where company_id = company);
  assert (select contract_total = 545 from public.job_financials where job_id = installation.job_id);
  assert (select status = 'unscheduled' from public.visits where id = installation.visit_id);
  assert (select status = 'paid' and amount_paid = 272.50 and balance_due = 0 from public.invoices where id = installation.invoice_id);

  booking := booking || '{"starts_at":"2027-01-06T01:00:00Z","ends_at":"2027-01-06T03:00:00Z"}';
  assert private.import_echo_installation(company, booking) = 'time_received';
  assert (select scheduled_on = '2027-01-05' and status = 'scheduled' from public.visits where id = installation.visit_id);
  update public.visits set starts_at = '2027-01-06T00:30:00Z' where id = installation.visit_id;
  assert private.import_echo_installation(company, booking) = 'unchanged';
  assert (select starts_at = '2027-01-06T00:30:00Z' from public.visits where id = installation.visit_id);
  assert (select count(*) = 1 from public.visits where company_id = company);
  assert not exists (select from public.outbox where company_id = company);

  -- A final invoice made by the office only bills the outstanding half.
  perform set_config('crewtavo.quiet', 'off', true);
  perform set_config('request.jwt.claim.sub', owner_id::text, true);
  final_invoice := public.create_invoice_for_job(installation.job_id);
  assert (select balance_due = 272.50 from public.invoices where id = final_invoice);
  perform set_config('request.jwt.claim.sub', '', true);

  assert private.import_echo_installation(company, booking || '{"payment_status":"refunded"}') = 'refunded';
  assert private.import_echo_installation(company, booking || '{"payment_status":"refunded"}') = 'unchanged';
  assert private.import_echo_installation(company, booking) = 'unchanged';
  assert (select status = 'void' from public.invoices where id = installation.invoice_id);
  assert (select count(*) = 2 and sum(amount) = 0 from public.payments where company_id = company);
  assert (select count(*) = 1 from public.notifications where company_id = company and title = 'Website deposit refunded');

  -- Dispatch booked the second customer's visit before the website did.
  booking := booking || jsonb_build_object('id', gen_random_uuid());
  assert private.import_echo_installation(company, booking - 'starts_at' - 'ends_at') = 'created';
  select * into strict installation from private.echo_installations
    where company_id = company and booking_id = (booking->>'id')::uuid;
  update public.visits set scheduled_on = '2027-01-08', status = 'scheduled' where id = installation.visit_id;
  assert private.import_echo_installation(company, booking) = 'time_received';
  assert private.import_echo_installation(company, booking) = 'unchanged';
  assert (select scheduled_on = '2027-01-08' and starts_at is null from public.visits where id = installation.visit_id);
  assert (select count(*) = 1 from public.notifications where company_id = company and title = 'Check website installation time');
end $$;
rollback;

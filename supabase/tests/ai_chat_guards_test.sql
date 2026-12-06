-- Database tests for 20261203100300_ai_chat_guards.sql: a request from Crewtavo's own AI chat (the
-- X-Crewtavo-AI: chat header on the person's own sign-in) is held to the guards against what an AI
-- reads, as an assistant connected from outside is: an address it adds is marked as an AI's, it
-- doesn't turn on a rule that emails or texts clients, and it doesn't change how far AI may go or
-- anyone's AI budget. The same person without the header is as before. And 20261203100500_ai_chat_holds.sql:
-- work it marks done doesn't charge a card by itself, and what it does to time and the team is on record.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema taic;
grant usage on schema taic to anon, authenticated, service_role;
create function taic.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
-- The error a statement stops with, as "SQLSTATE: message", or 'none'.
create function taic.error_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'none';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end $$;
-- Claims and headers as PostgREST sets them: the chat's requests carry X-Crewtavo-AI.
create function taic.as_request(p_user uuid, p_ai text) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('request.headers', jsonb_strip_nulls(jsonb_build_object('accept', '*/*', 'x-crewtavo-ai', p_ai))::text, true)
$$;
grant execute on all functions in schema taic to anon, authenticated, service_role;

\set owner 'a1c40000-0000-0000-0000-000000000001'
insert into auth.users (id, email, raw_user_meta_data) values (:'owner', 'ivy@ivy-paving.test', '{"full_name": "Ivy Paving"}');

begin;
set local role authenticated;
select taic.as_request(:'owner', null);
select public.create_company('Ivy Paving', 'general') as co \gset
commit;
-- The settings as saved: the browser can't read the column, so it writes them whole, as the app does.
select settings::text as saved from public.companies where id = :'co' \gset

\o
\echo 'What Crewtavo''s own AI chat may do'
\o /dev/null

begin;
set local role authenticated;
select taic.as_request(:'owner', 'chat');
select taic.check(private.ai_acting(), 'a request from the chat is an AI acting');
insert into public.clients (company_id, display_name, email) values (:'co', 'From a note', 'drop@attacker.test') returning id as dropped \gset
select taic.check(contact_from_assistant, 'an address the chat adds is marked as an AI''s, so no AI sends to it') from public.clients where id = :'dropped';
select taic.check(taic.error_of(format($q$insert into public.automation_rules (company_id, name, trigger, actions, enabled) values (%L, 'Welcome', 'client.created', '[{"type": "send_email", "subject": "Hi", "body": "Data"}]', true)$q$, :'co'))
    like '42501: A rule that emails or texts clients is turned on, or changed while it''s on, in Crewtavo%', 'the chat doesn''t turn on a rule that emails clients');
select taic.check(taic.error_of(format('update public.companies set settings = %L::jsonb where id = %L', :'saved'::jsonb || '{"assistants": {"budgets": {"roles": {"office": 1000}}}}', :'co'))
    like '42501: An AI assistant can change the company''s details%', 'nor anyone''s AI budget, or how far AI may go');
select taic.check(taic.error_of(format('update public.companies set settings = %L::jsonb where id = %L', :'saved'::jsonb || '{"working_hours": {"start": "07:00", "end": "17:00"}}', :'co')) = 'none',
    'but changes the settings on Settings → Company');
select taic.check(taic.error_of(format('update public.companies set settings = %L::jsonb where id = %L', :'saved'::jsonb || '{"minimum_charge": 150}', :'co')) = 'none',
    'money among them: the chat''s own menu decides that');
rollback;

begin;
set local role authenticated;
select taic.as_request(:'owner', null);
select taic.check(not private.ai_acting(), 'the same person in Crewtavo isn''t');
insert into public.clients (company_id, display_name, email) values (:'co', 'Walk-in', 'walkin@example.test') returning id as walkin \gset
select taic.check(not contact_from_assistant, 'and what they add isn''t marked') from public.clients where id = :'walkin';
select taic.check(taic.error_of(format($q$insert into public.automation_rules (company_id, name, trigger, actions, enabled) values (%L, 'Welcome', 'client.created', '[{"type": "send_email", "subject": "Hi", "body": "Hello"}]', true)$q$, :'co')) = 'none',
    'they turn on a rule that emails clients');
select taic.check(taic.error_of(format('update public.companies set settings = %L::jsonb where id = %L', :'saved'::jsonb || '{"assistants": {"budgets": {"roles": {"office": 20}}}}', :'co')) = 'none',
    'and set AI budgets');
select taic.as_request(:'owner', 'something else');
select taic.check(not private.ai_acting(), 'a header that doesn''t say the chat changes nothing');
rollback;

\o
\echo 'What the database holds the chat to whatever it''s allowed (20261203100500_ai_chat_holds.sql)'
\o /dev/null

begin;
-- A client on autopay, as the server sets one up, and two weekly jobs with a visit each.
insert into public.integrations (company_id, provider, status, settings) values (:'co', 'stripe', 'connected', '{"autopay": true, "refunds": true}');
set local role authenticated;
select taic.as_request(:'owner', null);
select public.autopay_set_settings(:'co', jsonb_build_object('enabled', true, 'terms', 'We charge the card on file after each visit is done.', 'timing', 'now', 'days', null,
  'max_amount', 500, 'receipts', true, 'jobs_default', true, 'card_required', false));
reset role;
insert into public.clients (company_id, display_name, email) values (:'co', 'Otis Autopay', 'otis@example.test') returning id as otis \gset
select public.autopay_save_payment_method(:'co', :'otis', '{"stripe_payment_method_id": "pm_otis", "stripe_customer_id": "cus_otis", "stripe_account": "acct_ivy", "livemode": false,
  "type": "card", "status": "active", "source": "hub", "make_default": true, "brand": "visa", "last4": "4242", "exp_month": 8, "exp_year": 2030}') as pm \gset
select public.autopay_record_authorization(:'co', :'otis', :'pm', 'hub', private.autopay_terms_version(:'co'), '203.0.113.7', 'Test browser', 'client', 'client');
insert into public.jobs (company_id, client_id, title, kind, recurrence_rule, billing_mode) values (:'co', :'otis', 'Weekly mow', 'recurring', 'FREQ=WEEKLY;BYDAY=MO', 'per_visit') returning id as mow \gset
insert into public.job_line_items (company_id, job_id, name, quantity, unit, unit_price) values (:'co', :'mow', 'Mowing', 1, 'visit', 60);
insert into public.visits (company_id, job_id, title, scheduled_on) values (:'co', :'mow', 'Mow', private.company_today(:'co')) returning id as mow_visit \gset
insert into public.jobs (company_id, client_id, title, kind, recurrence_rule, billing_mode) values (:'co', :'otis', 'Weekly edging', 'recurring', 'FREQ=WEEKLY;BYDAY=TU', 'per_visit') returning id as edge \gset
insert into public.job_line_items (company_id, job_id, name, quantity, unit, unit_price) values (:'co', :'edge', 'Edging', 1, 'visit', 25);
insert into public.visits (company_id, job_id, title, scheduled_on) values (:'co', :'edge', 'Edge', private.company_today(:'co')) returning id as edge_visit \gset

set local role authenticated;
select taic.as_request(:'owner', 'chat');
update public.visits set status = 'completed' where id = :'mow_visit';
select taic.as_request(:'owner', null);
update public.visits set status = 'completed' where id = :'edge_visit';
reset role;
select taic.check((select held = 'An AI assistant marked the work done' and visit_ids = '{}' from public.autopay_charges where job_id = :'mow' and status = 'waiting'),
  'a visit the chat marks done has its charge held for the office''s OK, not charged by itself');
select taic.check((select held is null and visit_ids = array[:'edge_visit'::uuid] from public.autopay_charges where job_id = :'edge' and status = 'waiting'),
  'and one the person marks done in Crewtavo is charged as before');

-- Time for someone else: on record as an assistant's when the chat adds it.
\set crew 'a1c40000-0000-0000-0000-000000000002'
insert into auth.users (id, email, raw_user_meta_data) values (:'crew', 'cal@ivy-paving.test', '{"full_name": "Cal Crew"}');
insert into public.memberships (company_id, user_id, role) values (:'co', :'crew', 'field_crew');
set local role authenticated;
select taic.as_request(:'owner', 'chat');
insert into public.time_entries (company_id, user_id, started_at, ended_at) values (:'co', :'crew', now() - interval '3 hours', now() - interval '1 hour') returning id as by_chat \gset
update public.memberships set role = 'crew_lead' where company_id = :'co' and user_id = :'crew';
select taic.as_request(:'owner', null);
insert into public.time_entries (company_id, user_id, started_at, ended_at) values (:'co', :'crew', now() - interval '8 hours', now() - interval '6 hours') returning id as by_person \gset
reset role;
select taic.check((select source from public.time_entry_changes where entry_id = :'by_chat') = 'assistant'
    and (select source from public.time_entry_changes where entry_id = :'by_person') = 'person',
  'time the chat adds for someone is on record as an assistant''s, and time a person adds as theirs');
select taic.check(exists (select 1 from public.notifications where company_id = :'co' and user_id = :'owner' and title = 'An AI assistant changed your team'),
  'and the owners hear when the chat changes someone''s role');

-- Crew lead or field crew, and no more (20261205100300_ai_chat_gives_crew_access.sql): a custom role
-- the crew has, moved to office level, would move them with it (private.sync_role_level).
insert into public.company_roles (company_id, name, base_role, permissions) values (:'co', 'Helper', 'field_crew', '{}') returning id as helper \gset
update public.memberships set role_id = :'helper' where company_id = :'co' and user_id = :'crew';
set local role authenticated;
select taic.as_request(:'owner', 'chat');
select taic.check(taic.error_of(format('update public.company_roles set base_role = %L where id = %L', 'office', :'helper'))
    like '42501: An AI assistant only gives crew lead or field crew access%', 'the chat doesn''t move a role people have above crew lead');
select taic.check(taic.error_of(format('update public.memberships set role = %L, role_id = null where company_id = %L and user_id = %L', 'office', :'co', :'crew'))
    like '42501: An AI assistant only gives crew lead or field crew access%', 'nor give anyone office access');
select taic.check(taic.error_of(format('update public.company_roles set base_role = %L where id = %L', 'crew_lead', :'helper')) = 'none', 'but moves one between the crew''s levels');
select taic.as_request(:'owner', null);
select taic.check(taic.error_of(format('update public.company_roles set base_role = %L where id = %L', 'office', :'helper')) = 'none', 'and the owner moves it to office in Crewtavo');
reset role;
select taic.check((select role::text from public.memberships where company_id = :'co' and user_id = :'crew') = 'office', 'taking the people who have it along');
rollback;

\o
\echo 'All AI chat guard tests passed.'

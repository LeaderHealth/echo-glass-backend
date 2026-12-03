-- Database tests for how far AI may go for each role (20261203100100_assistant_role_limits.sql):
-- an assistant connected from outside is held to its person's role's limit as it is to the switch
-- for everyone. Off: nothing. Look only and Ask first: it reads, and changes nothing. Make changes:
-- it changes what the person let it, but nothing with money and nothing deleted. The owner is never
-- limited, the strictest of someone's businesses holds, and ordinary sign-ins never notice.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema trl;
grant usage on schema trl to anon, authenticated, service_role;
create function trl.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function trl.error_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'none';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end $$;
create function trl.as_request(p_user uuid, p_client text, p_method text default 'GET', p_path text default '/clients') returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', 'authenticated', 'client_id', p_client))::text, true),
         set_config('request.method', p_method, true),
         set_config('request.path', p_path, true);
$$;
-- What the pre-request hook says to a request: 'none' when it goes through.
create function trl.hook(p_user uuid, p_client text, p_method text, p_path text) returns text language plpgsql as $$
begin
  perform trl.as_request(p_user, p_client, p_method, p_path);
  return trl.error_of('select hooks.before_request()');
end $$;
-- What Settings → AI assistants saves.
create function trl.set_assistants(p_company uuid, p_assistants jsonb) returns void language sql as $$
  update public.companies set settings = settings - 'assistants' || jsonb_build_object('assistants', p_assistants) where id = p_company;
$$;
grant execute on function trl.check(boolean, text), trl.error_of(text), trl.as_request(uuid, text, text, text), trl.hook(uuid, text, text, text) to anon, authenticated, service_role;

-- Dora owns Delta Drives, where Cal is a crew lead and Ola is in the office. Ola also owns Olive
-- Lawns. Each connected Claude and gave it full access.
\set dora 'd7c00000-0000-0000-0000-000000000001'
\set cal 'd7c00000-0000-0000-0000-000000000002'
\set ola 'd7c00000-0000-0000-0000-000000000003'
\set claude 'd7c00000-0000-0000-0000-00000000000a'
insert into auth.users (id, email, raw_user_meta_data) values
  (:'dora', 'dora@delta.test', '{"full_name": "Dora Delta"}'),
  (:'cal', 'cal@delta.test', '{"full_name": "Cal Crew"}'),
  (:'ola', 'ola@delta.test', '{"full_name": "Ola Office"}');

begin;
set local role authenticated;
select trl.as_request(:'dora', null, 'POST', '/rpc/create_company');
select public.create_company('Delta Drives', 'general') as co \gset
select trl.as_request(:'ola', null, 'POST', '/rpc/create_company');
select public.create_company('Olive Lawns', 'general') as olive \gset
commit;
insert into public.memberships (company_id, user_id, role) values (:'co', :'cal', 'crew_lead'), (:'co', :'ola', 'office');
insert into auth.oauth_clients (id, client_name, logo_uri) values (:'claude', 'Claude', null);
insert into public.assistant_connections (user_id, client_id, level, areas) values
  (:'dora', :'claude', 'full', '{}'), (:'cal', :'claude', 'full', '{}'), (:'ola', :'claude', 'full', '{}');

\o
\echo 'How far AI may go for each role'
\o /dev/null

-- ===== Not set: as before =======================================================================
begin;
set local role authenticated;
select trl.check(trl.hook(:'ola', :'claude', 'DELETE', '/clients') = 'none', 'not set: one with full access deletes, as before');
select trl.check((select public.assistant_switch()) = '{"state": "on"}'::jsonb, 'and the switch says on');
rollback;

-- ===== Off for the office =======================================================================
select trl.set_assistants(:'co', '{"roles": {"office": "off", "owner": "off"}}');
begin;
set local role authenticated;
select trl.check(trl.hook(:'ola', :'claude', 'GET', '/clients')
  = 'PT403: Delta Drives hasn''t turned AI assistants on for your role. An owner or admin can, in Crewtavo, under Settings → AI assistants.',
  'off for her role: Ola''s assistant gets nothing, even to read, and is told why');
select trl.check((select public.assistant_switch()) = jsonb_build_object('state', 'off', 'company', 'Delta Drives', 'company_id', :'co', 'role', 'office'), 'the switch says off, where, and that it was her role');
select trl.check(trl.hook(:'dora', :'claude', 'DELETE', '/clients') = 'none', 'the owner is never limited');
select trl.check(trl.hook(:'cal', :'claude', 'POST', '/visits') = 'none', 'nor a role nobody set');
select trl.check(trl.hook(:'ola', null, 'POST', '/clients') = 'none', 'and Ola herself works as ever');
rollback;

-- ===== Ask first, and Look only: only reads ======================================================
select trl.set_assistants(:'co', '{"roles": {"crew_lead": "ask"}}');
begin;
set local role authenticated;
select trl.as_request(:'cal', :'claude', 'GET', '/visits');
select hooks.before_request();
select trl.check(current_setting('transaction_read_only') = 'on', 'Ask first: Cal''s assistant reads, in a request that can''t change anything');
rollback;
begin;
set local role authenticated;
select trl.check(trl.hook(:'cal', :'claude', 'POST', '/visits')
  = 'PT403: For your role, Delta Drives lets assistants only look things up, not make changes. An owner or admin can change this in Crewtavo, under Settings → AI assistants.',
  'and changes nothing, as an assistant out there can''t wait for an OK');
select trl.check(not private.assistant_may_change('schedule', false), 'the guards on tables say the same');
rollback;
select trl.set_assistants(:'co', '{"roles": {"crew_lead": "read"}}');
begin;
set local role authenticated;
select trl.check(trl.hook(:'cal', :'claude', 'POST', '/visits') like 'PT403: For your role, Delta Drives lets assistants only look things up%', 'Look only: the same');
rollback;

-- ===== Make changes: nothing with money, nothing deleted =========================================
select trl.set_assistants(:'co', '{"roles": {"office": "changes"}}');
begin;
set local role authenticated;
select trl.check(trl.hook(:'ola', :'claude', 'POST', '/clients') = 'none', 'Make changes: Ola''s assistant adds a client');
select trl.check(trl.hook(:'ola', :'claude', 'PATCH', '/invoices')
  = 'PT403: For your role, Delta Drives lets assistants make changes, but not to money (prices, quotes, invoices, payments, pay or promo codes) and not delete things. An owner or admin can change this in Crewtavo, under Settings → AI assistants.',
  'but not an invoice, and is told why');
select trl.check(trl.hook(:'ola', :'claude', 'DELETE', '/clients') like 'PT403: For your role, Delta Drives lets assistants make changes, but not to money%', 'nor deletes a client');
select trl.check(private.assistant_may_change('clients', false) and not private.assistant_may_change('quotes', false) and not private.assistant_may_change('clients', true), 'the guards on tables say the same');
select trl.check((select public.assistant_switch()) = jsonb_build_object('state', 'changes', 'company', 'Delta Drives', 'company_id', :'co', 'role', 'office'), 'the switch says changes, and that it was her role');
rollback;
begin;
set local role authenticated;
select trl.as_request(:'ola', :'claude', 'POST', '/rpc/merge_clients');
select hooks.before_request();
select trl.check(current_setting('transaction_read_only') = 'on', 'a function that deletes answers in a request that can''t write');
rollback;
-- What she let it herself still holds: chosen areas without clients.
update public.assistant_connections set level = 'areas', areas = '{schedule}' where user_id = :'ola';
begin;
set local role authenticated;
select trl.check(trl.hook(:'ola', :'claude', 'POST', '/clients') like 'PT403: This assistant can''t change clients and properties.%', 'and what she didn''t let it, it still can''t, for her own reason');
rollback;
update public.assistant_connections set level = 'full', areas = '{}' where user_id = :'ola';

-- ===== The strictest of someone's businesses, and the switch for everyone first ==================
select trl.set_assistants(:'olive', '{"roles": {"office": "off"}}');
select trl.set_assistants(:'co', '{"read_only": true, "roles": {"office": "changes"}}');
begin;
set local role authenticated;
-- Ola owns Olive Lawns, so its office limit isn't hers; Delta Drives' look-only for everyone is.
select trl.as_request(:'ola', :'claude');
select trl.check((select public.assistant_switch()) = jsonb_build_object('state', 'read_only', 'company', 'Delta Drives', 'company_id', :'co'), 'her own business''s office limit isn''t hers; the strictest of the rest holds, and it was for everyone');
rollback;
select trl.set_assistants(:'co', '{"roles": {"office": "off"}, "read_only": true}');
begin;
set local role authenticated;
select trl.as_request(:'ola', :'claude');
select trl.check((select public.assistant_switch()) ->> 'state' = 'off', 'a role that''s off is stricter than look only for everyone');
rollback;
select trl.set_assistants(:'co', '{}');
select trl.set_assistants(:'olive', '{}');

-- ===== What crew leads and field crew read of it ================================================
select trl.check(private.field_settings('{"assistants": {"enabled": true, "roles": {"field_crew": "off"}, "budgets": {"roles": {"field_crew": 5}}}, "minimum_charge": 5}')
  = '{"assistants": {"roles": {"field_crew": "off"}}}'::jsonb, 'crew leads and field crew read each role''s limit, and nothing else about AI');
select trl.check(private.field_settings('{"assistants": {"enabled": false}}') = '{"assistants": {"roles": null}}'::jsonb, 'with none set, that there are none');

\o
\echo 'All role limit tests passed.'

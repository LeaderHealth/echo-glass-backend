-- Database tests for 20261203100300_ai_chat_guards.sql: a request from Crewtavo's own AI chat (the
-- X-Crewtavo-AI: chat header on the person's own sign-in) is held to the guards against what an AI
-- reads, as an assistant connected from outside is: an address it adds is marked as an AI's, it
-- doesn't turn on a rule that emails or texts clients, and it doesn't change how far AI may go or
-- anyone's AI budget. The same person without the header is as before.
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
\echo 'All AI chat guard tests passed.'

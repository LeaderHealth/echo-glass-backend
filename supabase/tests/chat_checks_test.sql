-- Database tests for Team chat's tightened checks (20261130100100_chat_checks.sql): an edit can't
-- ride on a cleared link; only real people and roles are mentioned; a notice its person can't read
-- isn't sent, and other notices go first; a deleted message's notices go; and leaving the business
-- takes someone's notices from their direct conversations.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema tcc;
grant usage on schema tcc to authenticated, service_role;
create function tcc.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function tcc.expect_error(p_sql text, p_what text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then raise notice 'ok - % (%)', p_what, sqlerrm; return; end;
  raise exception 'FAIL (expected an error): %', p_what;
end $$;
grant execute on all functions in schema tcc to authenticated, service_role;

-- Cass owns Cedar Crew; Lou is field crew, Mo is office.
insert into auth.users (id, email, raw_user_meta_data) values
  ('cc0c0000-0000-0000-0000-000000000001', 'cass@cedar.test', '{"full_name": "Cass Cedar"}'),
  ('cc0c0000-0000-0000-0000-000000000002', 'lou@cedar.test', '{"full_name": "Lou Pine"}'),
  ('cc0c0000-0000-0000-0000-000000000003', 'mo@cedar.test', '{"full_name": "Mo Oak"}');

begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000001", "role": "authenticated"}', true);
select public.create_company('Cedar Crew', 'lawn_care') as co \gset
insert into public.memberships (company_id, user_id, role) values
  (:'co', 'cc0c0000-0000-0000-0000-000000000002', 'field_crew'),
  (:'co', 'cc0c0000-0000-0000-0000-000000000003', 'office');
select tcc.check(public.chat_set_enabled(:'co', true), 'the owner turns chat on');
select id as general from public.chat_channels where company_id = :'co' and name = 'general' \gset
select id as office from public.chat_channels where company_id = :'co' and name = 'office' \gset
commit;

-- ===== An edit can't ride on a cleared link ====================================================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000002", "role": "authenticated"}', true);
insert into public.chat_messages (company_id, channel_id, author_id, body) values (:'co', :'general', 'cc0c0000-0000-0000-0000-000000000002', 'First') returning id as first \gset
insert into public.chat_messages (company_id, channel_id, author_id, body, reply_to) values (:'co', :'general', 'cc0c0000-0000-0000-0000-000000000002', 'Re: first', :'first') returning id as reply \gset
select tcc.expect_error(format('update public.chat_messages set reply_to = null, mention_all = true, pinned_by = %L where id = %L', 'cc0c0000-0000-0000-0000-000000000001', :'reply'),
  'clearing a reply can''t carry a mention or a pin along');
select tcc.expect_error(format('update public.chat_messages set reply_to = null, edited_at = %L where id = %L', '2020-01-01', :'reply'), 'nor an edited time');
select tcc.expect_error(format('update public.chat_messages set id = gen_random_uuid() where id = %L', :'first'), 'and a message keeps its id');
commit;
-- The server deleting the replied-to message still clears the link.
delete from public.chat_messages where id = :'first';
select tcc.check((select reply_to is null and body = 'Re: first' and not mention_all from public.chat_messages where id = :'reply'), 'a deleted message clears the reply to it, and nothing else');

-- ===== Only real people and roles are mentioned ===============================================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000003", "role": "authenticated"}', true);
insert into public.chat_messages (company_id, channel_id, author_id, body)
values (:'co', :'general', 'cc0c0000-0000-0000-0000-000000000003',
  'Hi <@cc0c0000-0000-0000-0000-000000000002> <@0f0f0f0f-0000-4000-8000-000000000000> <@&field_crew> <@&made_up_role> <@&0f0f0f0f-0000-4000-8000-000000000001>')
returning mention_users, mention_roles \gset m_
select tcc.check(:'m_mention_users' = '{cc0c0000-0000-0000-0000-000000000002}', 'a teammate is mentioned; someone made up isn''t');
select tcc.check(:'m_mention_roles' = '{field_crew}', 'a real role is mentioned; made-up ones aren''t');
insert into public.chat_messages (company_id, channel_id, author_id, body)
values (:'co', :'general', 'cc0c0000-0000-0000-0000-000000000003', (select string_agg('<@&field_crew> <@cc0c0000-0000-0000-0000-000000000002> <@&made_' || g || '>', ' ') from generate_series(1, 250) g))
returning cardinality(mention_users) as users, cardinality(mention_roles) as roles \gset
select tcc.check(:users = 1 and :roles = 1, 'hundreds of tokens are read as the few real ones');
commit;

-- ===== Notices: not sent once unreadable; others first; gone with the message ===================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000003", "role": "authenticated"}', true);
insert into public.chat_messages (company_id, channel_id, author_id, body) values (:'co', :'office', 'cc0c0000-0000-0000-0000-000000000003', 'Office only') returning id as office_msg \gset
insert into public.chat_messages (company_id, channel_id, author_id, body) values (:'co', :'general', 'cc0c0000-0000-0000-0000-000000000003', 'For everyone') returning id as general_msg \gset
commit;
-- As if the notices were written a minute ago: Lou (field crew) about #office, which he can't see,
-- and about #general, which he can; and a schedule change a moment later.
insert into public.notifications (company_id, user_id, kind, title, body, link, created_at) values
  (:'co', 'cc0c0000-0000-0000-0000-000000000002', 'chat', 'Mo posted in #office', 'Office only', '/chat/' || :'office' || '?message=' || :'office_msg', now() - interval '2 minutes'),
  (:'co', 'cc0c0000-0000-0000-0000-000000000002', 'chat', 'Mo posted in #general', 'For everyone', '/chat/' || :'general' || '?message=' || :'general_msg', now() - interval '2 minutes'),
  (:'co', 'cc0c0000-0000-0000-0000-000000000002', 'schedule', 'Your visit moved', 'Tomorrow at 9', '/schedule', now() - interval '1 minute');
select tcc.check(not private.chat_notice_readable('cc0c0000-0000-0000-0000-000000000002', '/chat/' || :'office' || '?message=' || :'office_msg'), 'Lou can''t read #office');
-- Other tests' notices wait, so the claim sees only these; and it's all undone after.
begin;
update public.notifications set deliver_after = now() + interval '1 day' where company_id <> :'co' and delivered_at is null;
select array_agg(kind || ':' || coalesce(title, '') order by kind) as claimed from public.claim_notification_deliveries(45, 1) \gset
select tcc.check(:'claimed' = '{"schedule:Your visit moved"}', 'a schedule change goes before Team chat''s notices');
select tcc.check((select delivery_error from public.notifications where link like '%' || :'office_msg') = 'Not sent: no longer theirs to read', 'the notice about #office isn''t sent to Lou');
select tcc.check((select delivery_failed_at is null from public.notifications where link like '%' || :'general_msg'), 'the one about #general still goes');
rollback;
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000003", "role": "authenticated"}', true);
update public.chat_messages set deleted_at = now() where id = :'general_msg';
commit;
select tcc.check(not exists (select 1 from public.notifications where link like '%' || :'general_msg'), 'deleting the message takes its notices');

-- ===== Leaving takes the notices from someone's direct conversations ===========================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "cc0c0000-0000-0000-0000-000000000003", "role": "authenticated"}', true);
select public.chat_start_direct(:'co', array['cc0c0000-0000-0000-0000-000000000002']::uuid[]) as dm \gset
insert into public.chat_messages (company_id, channel_id, author_id, body) values (:'co', :'dm', 'cc0c0000-0000-0000-0000-000000000003', 'Just between us') returning id as dm_msg \gset
commit;
select tcc.check(exists (select 1 from public.notifications where user_id = 'cc0c0000-0000-0000-0000-000000000002' and link like '/chat/' || :'dm' || '%'), 'Lou hears about the direct message');
update public.memberships set active = false where company_id = :'co' and user_id = 'cc0c0000-0000-0000-0000-000000000002';
select tcc.check(not exists (select 1 from public.notifications where user_id = 'cc0c0000-0000-0000-0000-000000000002' and link like '/chat/' || :'dm' || '%'), 'leaving the business takes his notices from it');
update public.memberships set active = true where company_id = :'co' and user_id = 'cc0c0000-0000-0000-0000-000000000002';
select tcc.check(not exists (select 1 from public.notifications where user_id = 'cc0c0000-0000-0000-0000-000000000002' and link like '/chat/' || :'dm' || '%'), 'and coming back brings none back');

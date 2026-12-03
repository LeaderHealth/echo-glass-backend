-- Database tests for the AI chat's history (20261203100000_assistant_chats.sql): a person sees,
-- renames, pins and deletes only their own chats, while they're on the business's team; the
-- messages are written by the server alone.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema tachat;
grant usage on schema tachat to authenticated, service_role;
create function tachat.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function tachat.expect_error(p_sql text, p_what text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then raise notice 'ok - % (%)', p_what, sqlerrm; return; end;
  raise exception 'FAIL (expected an error): %', p_what;
end $$;
create function tachat.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
grant execute on all functions in schema tachat to authenticated, service_role;

-- Ada owns Acorn Lawns; Ben works in the office there.
insert into auth.users (id, email, raw_user_meta_data) values
  ('ca7c0000-0000-0000-0000-000000000001', 'ada@acorn.test', '{"full_name": "Ada"}'),
  ('ca7c0000-0000-0000-0000-000000000002', 'ben@acorn.test', '{"full_name": "Ben"}');

begin;
set local role authenticated;
select tachat.as_user('ca7c0000-0000-0000-0000-000000000001');
select public.create_company('Acorn Lawns', 'lawn_care') as co \gset
reset role;
insert into public.memberships (company_id, user_id, role) values (:'co', 'ca7c0000-0000-0000-0000-000000000002', 'office');
-- The server starts a chat for each of them and writes a question and its answer.
insert into public.assistant_chats (id, company_id, user_id, title) values
  ('ca7c1000-0000-0000-0000-000000000001', :'co', 'ca7c0000-0000-0000-0000-000000000001', 'Who can take the Smith job?'),
  ('ca7c1000-0000-0000-0000-000000000002', :'co', 'ca7c0000-0000-0000-0000-000000000002', 'Invoices past due');
insert into public.assistant_messages (id, chat_id, role, text) values ('ca7c2000-0000-0000-0000-000000000001', 'ca7c1000-0000-0000-0000-000000000001', 'user', 'Who can take it?');
insert into public.assistant_messages (chat_id, role, reply_to, text) values ('ca7c1000-0000-0000-0000-000000000001', 'assistant', 'ca7c2000-0000-0000-0000-000000000001', 'Marco''s crew.');
select tachat.expect_error(format('insert into public.assistant_messages (chat_id, role, text) values (%L, %L, %L)', 'ca7c1000-0000-0000-0000-000000000001', 'assistant', 'x'),
  'an answer always says which question it answers');

set local role authenticated;
select tachat.as_user('ca7c0000-0000-0000-0000-000000000001');
select tachat.check((select count(*) from public.assistant_chats) = 1, 'Ada sees her own chat and not Ben''s');
select tachat.check((select count(*) from public.assistant_messages) = 2, 'and its messages');
update public.assistant_chats set title = 'Smith job', pinned = true where id = 'ca7c1000-0000-0000-0000-000000000001';
select tachat.check((select pinned from public.assistant_chats where id = 'ca7c1000-0000-0000-0000-000000000001'), 'she renames and pins it');
update public.assistant_chats set title = 'mine now' where id = 'ca7c1000-0000-0000-0000-000000000002';
delete from public.assistant_chats where id = 'ca7c1000-0000-0000-0000-000000000002';
select tachat.expect_error(format('update public.assistant_chats set user_id = %L', 'ca7c0000-0000-0000-0000-000000000002'), 'she can''t hand a chat to someone else');
select tachat.expect_error(format('insert into public.assistant_chats (company_id, user_id) values (%L, %L)', :'co', 'ca7c0000-0000-0000-0000-000000000001'), 'chats are started by the server');
select tachat.expect_error(format('insert into public.assistant_messages (chat_id, role, text) values (%L, %L, %L)', 'ca7c1000-0000-0000-0000-000000000001', 'user', 'hi'), 'and messages written by it');
select tachat.expect_error(format('update public.assistant_messages set text = %L', 'changed'), 'nobody rewrites what the AI said');

select tachat.as_user('ca7c0000-0000-0000-0000-000000000002');
select tachat.check((select title from public.assistant_chats) = 'Invoices past due', 'Ben''s chat was left alone by Ada');
select tachat.check((select count(*) from public.assistant_messages) = 0, 'and Ben sees none of Ada''s messages');
reset role;

-- Ben leaves the team: his chat is out of his reach until he's back.
select tachat.as_user('ca7c0000-0000-0000-0000-000000000001');
update public.memberships set active = false where user_id = 'ca7c0000-0000-0000-0000-000000000002';
set local role authenticated;
select tachat.as_user('ca7c0000-0000-0000-0000-000000000002');
select tachat.check((select count(*) from public.assistant_chats) = 0, 'someone who left the team doesn''t see their chats there');
reset role;

-- Deleting a chat takes its messages with it.
set local role authenticated;
select tachat.as_user('ca7c0000-0000-0000-0000-000000000001');
delete from public.assistant_chats where id = 'ca7c1000-0000-0000-0000-000000000001';
reset role;
select tachat.check((select count(*) from public.assistant_messages) = 0, 'deleting a chat deletes its messages');
commit;

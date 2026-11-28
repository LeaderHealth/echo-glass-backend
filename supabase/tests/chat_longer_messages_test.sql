-- Database tests for longer Team chat messages (20261130100000_chat_longer_messages.sql): a message, or
-- one scheduled to send later, can be up to 20,000 characters, and no longer.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema tlm;
grant usage on schema tlm to authenticated, service_role;
create function tlm.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function tlm.expect_error(p_sql text, p_what text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then raise notice 'ok - % (%)', p_what, sqlerrm; return; end;
  raise exception 'FAIL (expected an error): %', p_what;
end $$;
grant execute on all functions in schema tlm to authenticated, service_role;

-- Lou owns Long Lane Lawns and writes long.
insert into auth.users (id, email, raw_user_meta_data) values
  ('c10a0000-0000-0000-0000-000000000001', 'lou@longlane.test', '{"full_name": "Lou Long"}');

begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "c10a0000-0000-0000-0000-000000000001", "role": "authenticated"}', true);
select public.create_company('Long Lane Lawns', 'lawn_care') as co \gset
select tlm.check(public.chat_set_enabled(:'co', true), 'the owner turns chat on');
select id as general from public.chat_channels where company_id = :'co' and name = 'general' \gset

insert into public.chat_messages (company_id, channel_id, author_id, body)
values (:'co', :'general', 'c10a0000-0000-0000-0000-000000000001', repeat('Mow the back lot. ', 1111) || 'Go') returning id as long_msg \gset
select tlm.check((select length(body) from public.chat_messages where id = :'long_msg') = 20000, 'a message of 20,000 characters is kept whole');
select tlm.expect_error(format('insert into public.chat_messages (company_id, channel_id, author_id, body) values (%L, %L, %L, %L)', :'co', :'general', 'c10a0000-0000-0000-0000-000000000001', repeat('a', 20001)),
  'one character more is turned away');
select tlm.expect_error(format('update public.chat_messages set body = %L where id = %L', repeat('b', 20001), :'long_msg'), 'and so is an edit past it');

insert into public.chat_scheduled_messages (company_id, channel_id, author_id, body, send_at)
values (:'co', :'general', 'c10a0000-0000-0000-0000-000000000001', repeat('c', 20000), now() + interval '1 day');
select tlm.check((select count(*) from public.chat_scheduled_messages where length(body) = 20000) = 1, 'a scheduled message can be as long');
select tlm.expect_error(format('insert into public.chat_scheduled_messages (company_id, channel_id, author_id, body, send_at) values (%L, %L, %L, %L, now() + interval %L)', :'co', :'general', 'c10a0000-0000-0000-0000-000000000001', repeat('d', 20001), '1 day'),
  'but no longer');
commit;

-- A notification's words keep what a backslash kept as a word, and lose the marks.
select tlm.check(private.chat_plain(:'co', '5 \* 3, \`tick\`, \_under\_ and **bold** `code` ~~gone~~') = '5 * 3, `tick`, _under_ and bold code gone',
  'a notification shows an escaped mark as itself');
select tlm.check(private.chat_plain(:'co', E'\\# not a heading\n# Notes\n\\\\o/') = E'# not a heading\nNotes\n\\o/', 'and an escaped # or backslash too');

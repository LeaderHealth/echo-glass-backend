-- Database tests for what AI costs each business (20261203100200_ai_usage.sql): each person sees
-- what they spent, an owner or admin sees everyone's, nobody writes it but the server, and "this
-- month" is the business's own month, in its time zone.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema taiu;
grant usage on schema taiu to anon, authenticated, service_role;
create function taiu.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function taiu.error_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'none';
exception when others then
  return sqlstate;
end $$;
create function taiu.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
grant execute on function taiu.check(boolean, text), taiu.error_of(text), taiu.as_user(uuid) to anon, authenticated, service_role;

-- Ada owns Arbor Pros, where Otto is in the office and Cy leads a crew. Bea owns another business.
\set ada 'a1d50000-0000-0000-0000-000000000001'
\set otto 'a1d50000-0000-0000-0000-000000000002'
\set cy 'a1d50000-0000-0000-0000-000000000003'
\set bea 'a1d50000-0000-0000-0000-000000000004'
insert into auth.users (id, email, raw_user_meta_data) values
  (:'ada', 'ada@arbor.test', '{"full_name": "Ada Arbor"}'),
  (:'otto', 'otto@arbor.test', '{"full_name": "Otto Office"}'),
  (:'cy', 'cy@arbor.test', '{"full_name": "Cy Crew"}'),
  (:'bea', 'bea@birch.test', '{"full_name": "Bea Birch"}');

begin;
set local role authenticated;
select taiu.as_user(:'ada');
select public.create_company('Arbor Pros', 'general') as co \gset
select taiu.as_user(:'bea');
select public.create_company('Birch Co', 'general') as birch \gset
commit;
insert into public.memberships (company_id, user_id, role) values (:'co', :'otto', 'office'), (:'co', :'cy', 'crew_lead');

-- Arbor Pros keeps Los Angeles time. Otto spent $3 this month, a minute into it, and $5 a minute
-- before it began; Cy $1; an automation $0.50.
update public.companies set timezone = 'America/Los_Angeles' where id = :'co';
select date_trunc('month', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles' as month_began \gset
insert into public.ai_usage (company_id, user_id, model, output_tokens, cost_usd, created_at) values
  (:'co', :'otto', 'claude-sonnet-5-5', 300000, 3, :'month_began'::timestamptz + interval '1 minute'),
  (:'co', :'otto', 'claude-sonnet-5-5', 500000, 5, :'month_began'::timestamptz - interval '1 minute'),
  (:'co', :'cy', 'gpt-6.1-sol', 100000, 1, now()),
  (:'co', null, 'claude-opus-5-5', 25000, 0.5, now());

\o
\echo 'What AI costs each business'
\o /dev/null

begin;
set local role authenticated;
select taiu.as_user(:'otto');
select taiu.check((select count(*) from public.ai_usage) = 2 and (select bool_and(user_id = :'otto') from public.ai_usage), 'Otto sees what he spent, and nobody else''s');
select taiu.check((select array_agg(spent) from public.ai_spend_this_month(:'co')) = '{3.000000}', 'this month is the business''s month: $3, not the $5 the minute before it began');
select taiu.check(taiu.error_of('insert into public.ai_usage (company_id, user_id, model, cost_usd) values (''' || :'co' || ''', ''' || :'otto' || ''', ''x'', 0)') = '42501', 'he can''t write what he spent');
select taiu.check(taiu.error_of('update public.ai_usage set cost_usd = 0') = '42501', 'nor change it');
rollback;

begin;
set local role authenticated;
select taiu.as_user(:'ada');
select taiu.check((select count(*) from public.ai_usage) = 4, 'the owner sees everyone''s');
select taiu.check((select spent from public.ai_spend_this_month(:'co') where user_id = :'cy') = 1
  and (select spent from public.ai_spend_this_month(:'co') where user_id is null) = 0.5
  and (select count(*) from public.ai_spend_this_month(:'co')) = 3, 'and what each spent this month, and what no one asked for themselves');
select taiu.check((select array_agg(spent) from public.ai_spend_this_month(:'co', :'otto')) = '{3.000000}', 'or one person''s');
rollback;

begin;
set local role authenticated;
select taiu.as_user(:'bea');
select taiu.check((select count(*) from public.ai_usage) = 0 and (select count(*) from public.ai_spend_this_month(:'co')) = 0, 'another business sees none of it');
rollback;

begin;
set local role anon;
select taiu.check(taiu.error_of('select 1 from public.ai_usage') = '42501', 'nor does someone signed out');
rollback;

-- Taken off the team, Otto no longer sees what he spent there.
update public.memberships set active = false where company_id = :'co' and user_id = :'otto';
begin;
set local role authenticated;
select taiu.as_user(:'otto');
select taiu.check((select count(*) from public.ai_usage) = 0, 'someone no longer on the team sees none of it');
rollback;

\o
\echo 'All AI spending tests passed.'

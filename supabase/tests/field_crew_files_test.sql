-- Database tests for 20261205100400_field_crew_files_as_themselves.sql: field crew add photos and
-- files only on what they see, and as themselves, and can't move one they added somewhere else;
-- a material entry they logged stays theirs and on a job they're on. The office still changes any.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema tfcf;
grant usage on schema tfcf to authenticated, service_role;
create function tfcf.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
-- The error a statement stops with, as its SQLSTATE, or 'none'.
create function tfcf.error_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'none';
exception when others then
  return sqlstate;
end $$;
create function tfcf.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true)
$$;
grant execute on all functions in schema tfcf to authenticated, service_role;

\set pat 'ab200000-0000-0000-0000-000000000001'
\set ray 'ab200000-0000-0000-0000-000000000002'
\set olive 'ab200000-0000-0000-0000-000000000003'

begin;
-- Pat owns Ridge Roofing; Olive is in the office; Ray is field crew, on a visit of the Shingles job
-- and nothing of the Siding job.
insert into auth.users (id, email, raw_user_meta_data) values
  (:'pat', 'pat@ridge.test', '{"full_name": "Pat Owner"}'),
  (:'ray', 'ray@ridge.test', '{"full_name": "Ray Crew"}'),
  (:'olive', 'olive@ridge.test', '{"full_name": "Olive Office"}');
set local role authenticated;
select tfcf.as_user(:'pat');
select public.create_company('Ridge Roofing', 'general') as co \gset
reset role;
insert into public.memberships (company_id, user_id, role) values (:'co', :'ray', 'field_crew'), (:'co', :'olive', 'office');
insert into public.clients (company_id, display_name) values (:'co', 'Ann Ash') returning id as client \gset
insert into public.jobs (company_id, client_id, title) values (:'co', :'client', 'Shingles') returning id as job \gset
insert into public.jobs (company_id, client_id, title) values (:'co', :'client', 'Siding') returning id as other \gset
insert into public.visits (company_id, job_id, title, status, scheduled_on) values (:'co', :'job', '3 Ash Ln', 'in_progress', private.company_today(:'co')) returning id as visit \gset
insert into public.visit_assignees (company_id, visit_id, user_id) values (:'co', :'visit', :'ray');

\o
\echo 'Field crew add photos where they work, as themselves'
\o /dev/null
set local role authenticated;
select tfcf.as_user(:'ray');
insert into public.attachments (company_id, owner_type, owner_id, path, file_name)
  values (:'co', 'visit', :'visit', :'co' || '/visit/' || :'visit' || '/a.jpg', 'a.jpg') returning id as photo \gset
select tfcf.check((select created_by = :'ray' from public.attachments where id = :'photo'), 'the crew adds a photo to their visit, as themselves');
select tfcf.check(tfcf.error_of(format('insert into public.attachments (company_id, owner_type, owner_id, path, file_name) values (%L, %L, %L, %L, %L)',
  :'co', 'job', :'other', :'co' || '/job/' || :'other' || '/b.jpg', 'b.jpg')) = '42501', 'but not to a job they aren''t on');
select tfcf.check(tfcf.error_of(format('insert into public.attachments (company_id, owner_type, owner_id, path, file_name) values (%L, %L, %L, %L, %L)',
  :'co', 'invoice', :'other', :'co' || '/invoice/' || :'other' || '/b.jpg', 'b.jpg')) = '42501', 'nor to an invoice');
select tfcf.check(tfcf.error_of(format('insert into public.attachments (company_id, owner_type, owner_id, path, file_name, created_by) values (%L, %L, %L, %L, %L, %L)',
  :'co', 'visit', :'visit', :'co' || '/visit/' || :'visit' || '/c.jpg', 'c.jpg', :'pat')) = '42501', 'nor under someone else''s name');
select tfcf.check(tfcf.error_of(format('update public.attachments set owner_type = %L, owner_id = %L where id = %L', 'job', :'other', :'photo')) = '42501',
  'one they added doesn''t move to a job they aren''t on');
select tfcf.check(tfcf.error_of(format('update public.attachments set created_by = %L where id = %L', :'pat', :'photo')) = '42501', 'nor go under someone else''s name');
select tfcf.check(tfcf.error_of(format('update public.attachments set caption = %L where id = %L', 'Before', :'photo')) = 'none', 'but they caption it');

\o
\echo 'A material entry stays theirs, on a job they are on'
\o /dev/null
insert into public.job_materials (company_id, job_id, name, quantity, logged_by) values (:'co', :'job', 'Drip edge', 4, :'ray') returning id as used \gset
select tfcf.check(tfcf.error_of(format('update public.job_materials set job_id = %L where id = %L', :'other', :'used')) = '42501', 'it doesn''t move to a job they aren''t on');
select tfcf.check(tfcf.error_of(format('update public.job_materials set logged_by = %L where id = %L', :'pat', :'used')) = '42501', 'nor under someone else''s name');
select tfcf.check(tfcf.error_of(format('update public.job_materials set quantity = 5 where id = %L', :'used')) = 'none', 'but they fix how much');

\o
\echo 'The office still changes any'
\o /dev/null
select tfcf.as_user(:'olive');
select tfcf.check(tfcf.error_of(format('update public.attachments set owner_type = %L, owner_id = %L where id = %L', 'job', :'job', :'photo')) = 'none', 'the office moves a photo to the job');
select tfcf.check(tfcf.error_of(format('update public.job_materials set job_id = %L where id = %L', :'other', :'used')) = 'none', 'and an entry to another job');
insert into public.attachments (company_id, owner_type, owner_id, path, file_name) values (:'co', 'invoice', :'other', :'co' || '/invoice/' || :'other' || '/d.pdf', 'd.pdf');
rollback;

\o
\echo 'All field crew file tests passed.'

-- Database tests for 20261207100000_quote_photos.sql: record_photos with p_quote lists the photos on
-- that quote, and nothing else of its client's; for someone who can't see them, none. And for
-- 20261207100200_copies_keep_line_discounts.sql: a copy of a quote keeps a line's regular price.
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema tqp;
grant usage on schema tqp to authenticated, service_role;
create function tqp.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function tqp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true)
$$;
grant execute on all functions in schema tqp to authenticated, service_role;

\set pat 'ab200000-0000-0000-0000-000000000001'
\set ivy 'ab200000-0000-0000-0000-000000000002'

begin;
-- Pat owns Quoted Lawns; Ivy owns another business.
insert into auth.users (id, email, raw_user_meta_data) values
  (:'pat', 'pat@quoted.test', '{"full_name": "Pat Owner"}'),
  (:'ivy', 'ivy@other.test', '{"full_name": "Ivy Other"}');
set local role authenticated;
select tqp.as_user(:'pat');
select public.create_company('Quoted Lawns', 'general') as co \gset
select tqp.as_user(:'ivy');
select public.create_company('Other Lawns', 'general') as other \gset
reset role;
insert into public.clients (company_id, display_name) values (:'co', 'Will Parmer') returning id as client \gset
insert into public.quotes (company_id, client_id, title) values (:'co', :'client', 'Mowing') returning id as quote \gset
insert into public.quotes (company_id, client_id, title) values (:'co', :'client', 'Mulch') returning id as other_quote \gset
insert into public.attachments (company_id, owner_type, owner_id, path, file_name, content_type, created_by) values
  (:'co', 'quote', :'quote', :'co' || '/quote/' || :'quote' || '/a.jpg', 'yard.jpg', 'image/jpeg', :'pat'),
  (:'co', 'quote', :'quote', :'co' || '/quote/' || :'quote' || '/b.pdf', 'plan.pdf', 'application/pdf', :'pat'),
  (:'co', 'quote', :'other_quote', :'co' || '/quote/' || :'other_quote' || '/c.jpg', 'beds.jpg', 'image/jpeg', :'pat'),
  (:'co', 'client', :'client', :'co' || '/client/' || :'client' || '/d.jpg', 'house.jpg', 'image/jpeg', :'pat');

\o
\echo 'A quote''s Photos card lists its own photos'
\o /dev/null
set local role authenticated;
select tqp.as_user(:'pat');
select tqp.check((select array_agg(file_name) from public.record_photos(:'co', p_quote => :'quote')) = '{yard.jpg}', 'the quote''s photo, not its PDF, another quote''s or the client''s');
select tqp.check((select count(*) from public.record_photos(:'co', p_client => :'client')) = 3, 'the client''s card still lists all their photos');
select tqp.as_user(:'ivy');
select tqp.check((select count(*) from public.record_photos(:'co', p_quote => :'quote')) = 0, 'someone of another business sees none');

\o
\echo 'A copy of a quote keeps a line''s own discount'
\o /dev/null
select tqp.as_user(:'pat');
insert into public.quote_line_items (company_id, quote_id, name, quantity, unit, unit_price, list_price) values (:'co', :'quote', 'Mow', 2, 'ea', 85, 100);
select public.duplicate_quote(:'quote') as copy \gset
select tqp.check((select unit_price = 85 and list_price = 100 from public.quote_line_items where quote_id = :'copy'), 'the copy''s line has its price and its regular price');
rollback;

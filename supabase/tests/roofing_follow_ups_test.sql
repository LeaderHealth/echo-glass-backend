-- Database tests for a site visit booked from an estimate (20261205100000_site_visit_for_an_estimate:
-- the visit knows its estimate, is that estimate's client's, can't point at another business's
-- estimate, and stays on the schedule when the estimate is deleted) and for the field a measured
-- line's formula fills (20261205100100_line_formula_target: taken from its price-list item, and kept
-- once the item is deleted).
-- Run with scripts/test-db.sh (plain Postgres + prelude.sql). Any failed check stops with an error.
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

create schema t_follow;
grant usage on schema t_follow to anon, authenticated, service_role;
create function t_follow.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if not coalesce(p_ok, false) then raise exception 'FAIL: %', p_what; end if;
  raise notice 'ok - %', p_what;
end $$;
create function t_follow.expect_error(p_sql text, p_what text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then raise notice 'ok - % (%)', p_what, sqlerrm; return; end;
  raise exception 'FAIL (expected an error): %', p_what;
end $$;
grant execute on all functions in schema t_follow to anon, authenticated, service_role;

insert into auth.users (id, email, raw_user_meta_data) values
  ('f0110000-0000-0000-0000-000000000001', 'owner@eaveline.test', '{"full_name": "Rosa Ridge"}'),
  ('f0110000-0000-0000-0000-000000000002', 'sales@eaveline.test', '{"full_name": "Eli Estimator"}'),
  ('f0110000-0000-0000-0000-000000000003', 'owner@farside.test', '{"full_name": "Hal Hilltop"}');

begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f0110000-0000-0000-0000-000000000001", "role": "authenticated"}', true);
select public.create_company('Eaveline Roofing', 'roofing_exteriors') as co \gset
insert into public.clients (company_id, display_name) values (:'co', 'Jo Homeowner') returning id as client \gset
insert into public.clients (company_id, display_name) values (:'co', 'Lee Landlord') returning id as landlord \gset
insert into public.properties (company_id, client_id, line1) values (:'co', :'landlord', '9 Rental Row') returning id as rental \gset
insert into public.quotes (company_id, client_id, title) values (:'co', :'client', 'New roof') returning id as quote \gset
insert into public.services (company_id, name, unit, unit_price, formula) values (:'co', 'Ridge vent', 'ft', 9, 'ridge_ft') returning id as ridge \gset
insert into public.services (company_id, name, unit, unit_price, formula, formula_target) values (:'co', 'Steep roof, priced by its size', 'ea', 0, 'steep_squares * 65', 'unit_price') returning id as steep \gset
commit;
insert into public.memberships (company_id, user_id, role) values (:'co', 'f0110000-0000-0000-0000-000000000002', 'estimator');

begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f0110000-0000-0000-0000-000000000003", "role": "authenticated"}', true);
select public.create_company('Farside Exteriors', 'roofing_exteriors') as other \gset
insert into public.clients (company_id, display_name) values (:'other', 'Their Client') returning id as other_client \gset
insert into public.quotes (company_id, client_id, title) values (:'other', :'other_client', 'Their roof') returning id as other_quote \gset
commit;

-- ===== A site visit booked from an estimate =====================================================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f0110000-0000-0000-0000-000000000002", "role": "authenticated"}', true);
insert into public.visits (company_id, quote_id, kind, title, scheduled_on) values (:'co', :'quote', 'assessment', 'Site visit: New roof', current_date + 3) returning id as visit \gset
select t_follow.check((select quote_id = :'quote' from public.visits where id = :'visit'), 'whoever prices work books a site visit for an estimate, and the visit knows the estimate');
select t_follow.expect_error(
  format('insert into public.visits (company_id, quote_id, kind, title, scheduled_on) values (%L, %L, %L, %L, current_date + 3)', :'co', :'other_quote', 'assessment', 'Not ours'),
  'a visit can''t be for another business''s estimate');
commit;

select t_follow.check((select private.visit_client(v) = :'client' from public.visits v where v.id = :'visit'), 'a site visit with no property is the estimate''s client''s');
-- The estimate wins over the property: a visit for Jo's estimate at a landlord's address is Jo's.
update public.visits set property_id = :'rental' where id = :'visit';
select t_follow.check((select private.visit_client(v) = :'client' from public.visits v where v.id = :'visit'), 'the estimate''s client comes before the property''s');

delete from public.quotes where id = :'quote';
select t_follow.check((select quote_id is null and property_id = :'rental' from public.visits where id = :'visit'), 'deleting the estimate leaves its visit on the schedule, no longer tied to it');

-- ===== The field a measured line's formula fills ===============================================
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f0110000-0000-0000-0000-000000000001", "role": "authenticated"}', true);
insert into public.quotes (company_id, client_id, title) values (:'co', :'client', 'Steep roof') returning id as q2 \gset
insert into public.quote_line_items (company_id, quote_id, service_id, name, quantity, unit_price, formula) values (:'co', :'q2', :'steep', 'Steep roof, priced by its size', 1, 1560, 'steep_squares * 65') returning id as steep_line \gset
insert into public.quote_line_items (company_id, quote_id, service_id, name, quantity, unit_price, formula) values (:'co', :'q2', :'ridge', 'Ridge vent', 45, 9, 'ridge_ft') returning id as ridge_line \gset
insert into public.quote_line_items (company_id, quote_id, name, quantity, unit_price) values (:'co', :'q2', 'Typed by hand', 1, 100) returning id as hand_line \gset
commit;
select t_follow.check((select formula_target = 'unit_price' from public.quote_line_items where id = :'steep_line'), 'a line made from an item whose formula sets the price says so itself');
select t_follow.check((select formula_target = 'quantity' from public.quote_line_items where id = :'ridge_line'), 'a line made from an item whose formula sets the quantity says quantity');
select t_follow.check((select formula_target = 'quantity' from public.quote_line_items where id = :'hand_line'), 'a line typed by hand says quantity');

delete from public.services where id = :'steep';
select t_follow.check((select service_id is null and formula_target = 'unit_price' from public.quote_line_items where id = :'steep_line'), 'the line keeps which field its formula fills once its price-list item is deleted');

-- A copy of that line, its item gone, keeps what it was given.
insert into public.quote_line_items (company_id, quote_id, name, quantity, unit_price, formula, formula_target) values (:'co', :'q2', 'Steep roof, priced by its size', 1, 1560, 'steep_squares * 65', 'unit_price') returning id as copy_line \gset
select t_follow.check((select formula_target = 'unit_price' from public.quote_line_items where id = :'copy_line'), 'a copied line with no item keeps what it was given');

-- A copy of the quote takes it along (duplicate_quote), item or no item.
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f0110000-0000-0000-0000-000000000001", "role": "authenticated"}', true);
select public.duplicate_quote(:'q2') as q3 \gset
commit;
select t_follow.check(
  (select count(*) = 2 and bool_and(service_id is null) from public.quote_line_items where quote_id = :'q3' and formula_target = 'unit_price'),
  'a copy of the quote keeps which field each formula fills, for lines whose item is gone too');
select t_follow.check((select formula_target = 'quantity' from public.quote_line_items where quote_id = :'q3' and name = 'Ridge vent'), 'and the copy''s other lines say quantity');

-- Put on another item, it takes that item's.
update public.quote_line_items set service_id = :'ridge', formula = 'ridge_ft' where id = :'copy_line';
select t_follow.check((select formula_target = 'quantity' from public.quote_line_items where id = :'copy_line'), 'a line moved to another item takes that item''s');
select t_follow.expect_error(
  format('update public.quote_line_items set formula_target = %L where id = %L', 'total', :'hand_line'),
  'only the quantity or the price');

\o
\echo 'All roofing follow-up tests passed.'

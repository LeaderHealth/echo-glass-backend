-- A site visit booked from an estimate (Roofing: once the homeowner says yes to the range, "Book a
-- time") is a visit on the schedule that knows its estimate, the way an assessment knows its
-- request. The estimate shows when it's booked and with whom; the visit opens the estimate.
-- An estimate deleted lets go of its visit: what's on the schedule, and anyone's time on it, stays.
-- supabase/tests/roofing_follow_ups_test.sql covers it.
alter table public.visits add column quote_id uuid;
alter table public.visits add constraint visits_quote_fkey
  foreign key (company_id, quote_id) references public.quotes (company_id, id) on delete set null (quote_id);
create index visits_quote_idx on public.visits (quote_id) where quote_id is not null;
-- A visit's columns are read one by one (20261122000100): a new one needs its own grant.
grant select (quote_id) on public.visits to authenticated;

-- Whose visit it is: the estimate's client too, for one booked without a property.
create or replace function private.visit_client(p_visit public.visits) returns uuid
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select client_id from public.jobs where id = p_visit.job_id),
    (select client_id from public.requests where id = p_visit.request_id),
    (select client_id from public.quotes where id = p_visit.quote_id),
    (select client_id from public.properties where id = p_visit.property_id)
  )
$$;

notify pgrst, 'reload schema';

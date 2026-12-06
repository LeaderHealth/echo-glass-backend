-- Photos and files, and logged materials, go where the person adding them works, under their own name.
--
-- Anyone on the team could add an attachment to any record of the company by its id
-- (20261016000200_operations.sql's attachments_insert), and give it anyone's name as who added it;
-- whoever added one could then move it to any other record (20261017000600_hardening.sql). Field
-- crew now add and move them only on what they see (attachments_read, 20261112000110_crew_contacts.sql),
-- and a sub on their own visits, as before (20261025002003_sub_field_app.sql). Everyone adds them as
-- themselves; the office still changes any.
--
-- A material entry someone logged could likewise be moved to any job and put under anyone's name
-- for its day (20261017002500_change_orders_and_materials.sql's job_materials_update): it now stays
-- as its insert allows, theirs and on a job they're on. The office and crew leads fix any, as before.
--
-- supabase/tests/field_crew_files_test.sql covers it.

-- What `auth.uid()` may file a photo or file under: the office, estimators and crew leads anything
-- of the company's; field crew what they see; a sub their own visits.
create function private.may_file_under(p_company uuid, p_type text, p_owner uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.has_role(p_company, '{owner,admin,office,estimator,crew_lead}')
    or (private.has_role(p_company, '{field_crew}') and case p_type
      when 'visit' then private.assigned_to_visit(p_owner)
      when 'job' then private.crew_sees_job(p_owner)
      when 'quote' then p_owner in (select private.crew_quotes())
      when 'property' then private.crew_sees_property(p_owner)
      when 'request' then private.crew_sees_request(p_owner)
      when 'client' then private.crew_sees_client(p_owner)
      else false
    end)
    or (p_type = 'visit' and (p_company, p_owner) in (select v.company_id, v.visit_id from private.my_sub_visits() v))
$$;
revoke all on function private.may_file_under(uuid, text, uuid) from public;
grant execute on function private.may_file_under(uuid, text, uuid) to authenticated;

drop policy attachments_insert on public.attachments;
create policy attachments_insert on public.attachments for insert to authenticated
  with check (created_by = (select auth.uid()) and private.may_file_under(company_id, owner_type, owner_id));

drop policy attachments_update on public.attachments;
create policy attachments_update on public.attachments for update to authenticated
  using (private.has_role(company_id, '{owner,admin,office}') or created_by = (select auth.uid()))
  with check (
    private.has_role(company_id, '{owner,admin,office}')
    or (created_by = (select auth.uid()) and private.may_file_under(company_id, owner_type, owner_id))
  );

drop policy job_materials_update on public.job_materials;
create policy job_materials_update on public.job_materials for update to authenticated
  using (private.has_role(company_id, '{owner,admin,office,crew_lead}') or (logged_by = (select auth.uid()) and logged_at > now() - interval '1 day'))
  with check (
    private.has_role(company_id, '{owner,admin,office,crew_lead}')
    or (logged_by = (select auth.uid())
        and (private.has_role(company_id, '{estimator}') or (private.is_member(company_id) and private.crew_sees_job(job_id))))
  );

-- The policies above check membership once per query (20261018000990_policy_lookups).
select private.fold_member_checks('public.attachments');
select private.fold_member_checks('public.job_materials');

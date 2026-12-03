-- How far AI may go for each role (Settings → AI assistants, and the permission menu in Crewtavo's
-- own chat): companies.settings.assistants.roles, {"crew_lead": "ask", "field_crew": "off", ...}.
-- Crewtavo's own chat holds people to it in the API (apps/api/src/routes/assistant.ts). An
-- assistant connected from outside (Claude, ChatGPT) is held to it here too, as it is to the switch
-- for everyone (20261112000530_assistants_off_everywhere.sql), so the Data API can't go round it:
--
--   off       its token reads and writes nothing, as when assistants are off for everyone
--   read      it reads and writes nothing
--   ask       the same: Crewtavo's chat makes each change wait for an OK, which an assistant out
--             there can't, so it only looks
--   changes   it changes what the person let it, but nothing with money and nothing deleted
--   full      (or not set) whatever the person let it, as before
--
-- The owner is never limited. As with the switch, a token is the person's and not a company's, so
-- for someone on the team of several businesses the strictest of them holds, and the answer names
-- the business that set it and, when it was a role's limit rather than the switch for everyone,
-- the role. An assistant never changes settings.assistants itself (private.assistant_company_guard).

-- The switch, now with the person's role's limit: {state: on | changes | read_only | off, company,
-- company_id, role}. Off comes before read only, before changes.
create or replace function private.assistant_switch() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when private.assistant_client() is null then '{"state": "on"}'::jsonb else coalesce((
    select jsonb_strip_nulls(jsonb_build_object(
      'state', case s.rank when 0 then 'off' when 1 then 'read_only' else 'changes' end,
      'company', s.name, 'company_id', s.id,
      'role', case when s.by_role < s.by_company then s.role end))
    from (
      select c.id, c.name, m.role::text as role, r.by_company, r.by_role, least(r.by_company, r.by_role) as rank
      from public.memberships m
      join public.companies c on c.id = m.company_id
      cross join lateral (select
        case
          when c.settings -> 'assistants' -> 'enabled' = 'false'::jsonb then 0
          when c.settings -> 'assistants' -> 'read_only' = 'true'::jsonb then 1
          else 3
        end as by_company,
        case when m.role = 'owner' then 3 else case c.settings -> 'assistants' -> 'roles' ->> m.role::text
          when 'off' then 0 when 'read' then 1 when 'ask' then 1 when 'changes' then 2 else 3
        end end as by_role
      ) r
      where m.user_id = (select auth.uid()) and m.active and m.role <> 'subcontractor'
    ) s
    where s.rank < 3
    order by s.rank, s.name, s.id
    limit 1
  ), '{"state": "on"}'::jsonb) end
$$;

-- As in 20261112000530_assistants_off_everywhere.sql, and under a role's Make changes nothing with
-- money and nothing deleted.
create or replace function private.assistant_may_change(p_area text, p_delete boolean) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.assistant_client() is null or (exists (
    select 1 from public.assistant_connections a
    where a.user_id = (select auth.uid()) and a.client_id = private.assistant_client()
      and (a.level = 'full'
        or (a.level = 'full_no_money' and not private.assistant_money_area(p_area))
        or (a.level = 'areas' and not p_delete and p_area = any (a.areas)))
  ) and (
    select x.state = 'on' or (x.state = 'changes' and not p_delete and not private.assistant_money_area(p_area))
    from (select private.assistant_switch() ->> 'state' as state) x
  ))
$$;

-- As in 20261123100600_assistant_prices_are_money.sql, saying when it was the role's limit.
create or replace function hooks.before_request() returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_method text := current_setting('request.method', true);
  v_path text := coalesce(current_setting('request.path', true), '');
  v_table text := ltrim(v_path, '/');
  v_area text;
  v_level text;
  v_areas text[];
  v_switch jsonb;
  -- Taking someone off a crew or a visit, or a machine off a visit, is a change, not deleting.
  v_delete boolean := v_method = 'DELETE' and ltrim(v_path, '/') not in ('crew_members', 'visit_assignees', 'visit_equipment');
begin
  if private.assistant_client() is null then return; end if;
  v_switch := private.assistant_switch();
  if v_path = '/rpc/assistant_switch' then
    perform set_config('transaction_read_only', 'on', true);
    return;
  end if;
  if v_switch ->> 'state' = 'off' then
    raise exception using errcode = 'PT403', message = case when v_switch ? 'role' then format(
      '%s hasn''t turned AI assistants on for your role. An owner or admin can, in Crewtavo, under Settings → AI assistants.', v_switch ->> 'company')
    else format(
      'AI assistants are turned off for %s. An owner or admin can turn them on in Crewtavo, under Settings → AI assistants.', v_switch ->> 'company') end;
  end if;
  if v_method in ('GET', 'HEAD') then
    perform set_config('transaction_read_only', 'on', true);
    return;
  end if;
  if v_path like '/rpc/%' then
    -- A function that writes for its area, or one that answers but can't write. One that removes
    -- something for good (merging two clients deletes one) needs what deleting a row needs.
    v_area := private.assistant_rpc_area(substr(v_path, 6));
    v_delete := v_area is not null and private.assistant_rpc_deletes(substr(v_path, 6));
    if v_delete and not private.assistant_may_change(v_area, true) and private.assistant_may_change(v_area, false) then
      raise exception using errcode = 'PT403',
        message = 'This assistant can''t delete things. Only an assistant with full access can, in Crewtavo, under Settings → AI assistants.';
    end if;
    if v_area is null or not private.assistant_may_change(v_area, v_delete) then
      perform set_config('transaction_read_only', 'on', true);
    end if;
    return;
  end if;
  v_area := private.assistant_table_area(v_table);
  if v_area is not null and private.assistant_may_change(v_area, v_delete) then return; end if;
  select a.level, a.areas into v_level, v_areas from public.assistant_connections a
  where a.user_id = (select auth.uid()) and a.client_id = private.assistant_client();
  raise exception using errcode = 'PT403', message = case
    when v_switch ->> 'state' = 'read_only' and v_switch ? 'role' then format(
      'For your role, %s lets assistants only look things up, not make changes. An owner or admin can change this in Crewtavo, under Settings → AI assistants.', v_switch ->> 'company')
    when v_switch ->> 'state' = 'read_only' then format(
      'Assistants can only look things up for %s, not make changes. An owner or admin can change this in Crewtavo, under Settings → AI assistants.', v_switch ->> 'company')
    when v_area is null then 'An AI assistant can''t change this. Do it in Crewtavo itself.'
    -- The person let it, and only the role's limit stands in the way.
    when v_switch ->> 'state' = 'changes' and (v_level = 'full'
      or (v_level = 'full_no_money' and not private.assistant_money_area(v_area))
      or (v_level = 'areas' and not v_delete and v_area = any (v_areas))) then format(
      'For your role, %s lets assistants make changes, but not to money (prices, quotes, invoices, payments, pay or promo codes) and not delete things. An owner or admin can change this in Crewtavo, under Settings → AI assistants.', v_switch ->> 'company')
    when v_level = 'full_no_money' and private.assistant_money_area(v_area) then
      'This assistant can''t change money: prices, quotes, invoices, payments, pay or promo codes. To let it, give it Full access in Crewtavo, under Settings → AI assistants.'
    when v_delete and v_level = 'areas' then
      'This assistant can''t delete things. Only an assistant with full access can, in Crewtavo, under Settings → AI assistants.'
    else format('This assistant can''t change %s. To let it, choose what it can change in Crewtavo, under Settings → AI assistants.', case v_area
      when 'clients' then 'clients and properties' when 'records' then 'requests and notes' when 'jobs' then 'jobs'
      when 'schedule' then 'the schedule' when 'time' then 'clocks and timesheets' when 'quotes' then 'quotes'
      when 'invoices' then 'invoices and payments' when 'pay' then 'pay' when 'company' then 'company details'
      when 'prices' then 'prices' when 'crews' then 'crews' when 'checklists' then 'checklists'
      when 'booking' then 'booking forms' when 'guides' then 'guides' when 'team' then 'people and roles'
      when 'templates' then 'document styles and contract terms' when 'marketing' then 'campaigns, reviews and social posts'
      when 'promos' then 'promo codes' else 'automations' end)
  end;
end $$;

-- Crew leads and field crew read how far AI may go for each role, and nothing else of
-- settings.assistants (the budgets least of all), so the Assistant isn't offered to a role it's off
-- for. Otherwise as 20261123100100_prices_and_settings_for_the_office.sql. Mirrors fieldSettings in
-- packages/core/src/companySettings.ts.
create or replace function private.field_settings(p_settings jsonb) returns jsonb
language sql immutable parallel safe set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.key,
           case when e.key = any (array['team_chat', 'drive', 'marketing', 'paving_app', 'roofing_app', 'snow_app', 'careers', 'website'])
                then jsonb_build_object('enabled', case when jsonb_typeof(e.value) = 'object' then e.value -> 'enabled' end)
                when e.key = 'assistants'
                then jsonb_build_object('roles', case when jsonb_typeof(e.value) = 'object' then e.value -> 'roles' end)
                else e.value end), '{}')
  from jsonb_each(case when jsonb_typeof(p_settings) = 'object' then p_settings else '{}' end) e
  where e.key = any (array['clock', 'branding', 'working_hours', 'schedule', 'depot', 'arrival_window_min', 'maps', 'files',
                           'contact_messages', 'receipt_reading', 'assistants',
                           'team_chat', 'drive', 'marketing', 'paving_app', 'roofing_app', 'snow_app', 'careers', 'website'])
$$;

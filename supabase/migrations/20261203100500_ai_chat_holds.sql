-- Crewtavo's own AI chat is held to the rest of what the database holds an assistant connected from
-- outside to whatever it's allowed (20261203100300_ai_chat_guards.sql made the first three so). These
-- still asked only for an outside assistant's client_id, which the chat's requests don't carry:
--
-- 1. Autopay: work an AI marked done doesn't charge the client's card by itself. The charge is held,
--    saying so, for the office's OK (20261101000100_autopay.sql). The chat marking a visit done at
--    Make changes ("nothing with money") charged the card unasked.
-- 2. The owners hear about every change an AI makes to the team, and time an AI adds, changes,
--    approves or deletes is on record as an assistant's (20261019002000_assistant_more_areas.sql,
--    20261113001800_time_entry_changes.sql).
-- 3. A guide's share link and a person's ChatGPT plan are for people, not for an AI acting for them
--    (20261123100500_public_upload_links.sql, 20261113001900_chatgpt_plans.sql).
--
-- Each is as it was, asking private.ai_acting() instead. And two indexes for what deleting a person
-- or a company looks up.
--
-- supabase/tests/ai_chat_guards_test.sql covers it.

-- As in 20261101000100_autopay.sql, for the chat too.
create or replace function private.autopay_queue(p_job uuid, p_bill text, p_visit uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs;
  v_pm uuid;
  v_autopay jsonb;
  v_wait interval;
  v_assistant boolean := private.ai_acting();
  v_visits uuid[] := case when p_visit is null or v_assistant then '{}'::uuid[] else array[p_visit] end;
begin
  select * into j from public.jobs where id = p_job;
  if not found or not j.autopay or j.status = 'archived' then return; end if;
  if (p_bill = 'visits' and (j.kind <> 'recurring' or j.billing_mode <> 'per_visit'))
     or (p_bill = 'standard' and (j.kind <> 'one_off' or j.billing_mode <> 'on_completion')) then return; end if;
  v_pm := private.autopay_ready(j.company_id, j.client_id);
  if v_pm is null then return; end if;
  select private.autopay_of(c.settings) into v_autopay from public.companies c where c.id = j.company_id;
  v_wait := case when v_autopay ->> 'timing' = 'days' then make_interval(days => private.autopay_days(v_autopay) + 1) else interval '1 day' end;
  insert into public.autopay_charges (company_id, client_id, job_id, bill, payment_method_id, due_at, visit_ids, held)
  values (j.company_id, j.client_id, j.id, p_bill, v_pm, private.autopay_due(j.company_id), v_visits,
          case when v_assistant then 'An AI assistant marked the work done' end)
  on conflict (job_id) where status = 'waiting' and invoice_id is null
  do update set due_at = least(greatest(public.autopay_charges.due_at, excluded.due_at), public.autopay_charges.created_at + v_wait),
                payment_method_id = excluded.payment_method_id,
                held = coalesce(public.autopay_charges.held, excluded.held),
                visit_ids = case when excluded.visit_ids <@ public.autopay_charges.visit_ids then public.autopay_charges.visit_ids
                                 else public.autopay_charges.visit_ids || excluded.visit_ids end;
end $$;

-- As in 20261019002000_assistant_more_areas.sql, for the chat too.
create or replace function private.assistant_team_notice() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := coalesce(new.company_id, old.company_id);
  v_actor text := coalesce((select full_name from public.profiles where user_id = (select auth.uid())), 'Someone');
  v_subject uuid;
  v_name text;
  -- A level as people read it (packages/core/src/roles.ts ROLE_LABELS).
  v_level text;
  v_what text[] := '{}';
  v_summary text;
begin
  if not private.ai_acting() then return null; end if;
  -- Each statement only reads the columns of the table it runs for.
  if tg_table_name = 'memberships' then
    v_subject := coalesce(new.user_id, old.user_id);
    v_name := coalesce((select coalesce(full_name, email) from public.profiles where user_id = v_subject), 'someone');
    if tg_op <> 'DELETE' then
      v_level := coalesce((select name from public.company_roles where id = new.role_id), case new.role::text
        when 'owner' then 'Owner' when 'admin' then 'Admin' when 'office' then 'Office' when 'estimator' then 'Estimator'
        when 'crew_lead' then 'Crew lead' else 'Field crew' end);
    end if;
    if tg_op = 'INSERT' then
      v_what := array[format('added %s as %s', v_name, v_level)];
    elsif tg_op = 'DELETE' then
      v_what := array[format('removed %s', v_name)];
    else
      if new.role is distinct from old.role or new.role_id is distinct from old.role_id then
        v_what := v_what || format('changed %s''s role to %s', v_name, v_level);
      end if;
      if new.active is distinct from old.active then
        v_what := v_what || case when new.active then format('gave %s access back', v_name) else format('took away %s''s access', v_name) end;
      end if;
      if new.labor_rate is distinct from old.labor_rate then
        v_what := v_what || format('changed %s''s pay rate', v_name);
      end if;
    end if;
  elsif tg_op = 'DELETE' then
    v_subject := old.id;
    v_what := array[format('deleted the %s role', old.name)];
  else
    v_subject := new.id;
    v_what := array[format('saved the %s role', new.name)];
  end if;
  if cardinality(v_what) = 0 then return null; end if;
  v_summary := format('%s''s AI assistant %s', v_actor, array_to_string(v_what, ', '));
  perform private.emit(v_company, 'assistant.team', tg_table_name, v_subject, v_summary);
  insert into public.notifications (company_id, user_id, kind, title, body, link)
  select v_company, m.user_id, 'security', 'An AI assistant changed your team', v_summary, '/settings?tab=team'
  from public.memberships m where m.company_id = v_company and m.role = 'owner' and m.active;
  return null;
end $$;

create or replace function private.assistant_time_notice() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.time_entries := coalesce(new, old);
  v_name text := coalesce((select full_name from public.profiles where user_id = v_row.user_id), 'someone');
  v_what text;
begin
  if not private.ai_acting() then return null; end if;
  v_what := case
    when tg_op = 'INSERT' then format('added time for %s', v_name)
    when tg_op = 'DELETE' then format('deleted time for %s', v_name)
    when new.approved_at is not null and old.approved_at is null then format('approved %s''s time', v_name)
    when new.approved_at is null and old.approved_at is not null then format('took back approval of %s''s time', v_name)
    else format('changed %s''s time', v_name)
  end;
  perform private.emit(v_row.company_id, 'assistant.time', 'time_entry', v_row.id,
    format('%s''s AI assistant %s', coalesce((select full_name from public.profiles where user_id = (select auth.uid())), 'Someone'), v_what),
    jsonb_build_object('user_id', v_row.user_id, 'started_at', v_row.started_at, 'ended_at', v_row.ended_at));
  return null;
end $$;

-- As in 20261125100110_words_for_clients_subs_and_crew.sql, for the chat too.
create or replace function private.time_entry_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.time_entries := coalesce(new, old);
  v_by uuid := (select auth.uid());
  v_reasons jsonb := coalesce(nullif(current_setting('crewtavo.time_change_reasons', true), ''), '{}')::jsonb;
  v_given boolean;
  v_reason text;
  v_stack text;
  v_source text;
  v_edit boolean;
  v_tz text;
  v_country text;
  v_body text;
begin
  -- Why, if this write said: once, for this entry.
  v_given := v_reasons ? v_row.id::text;
  if v_given then
    v_reason := nullif(v_reasons ->> v_row.id::text, '');
    perform set_config('crewtavo.time_change_reasons', (v_reasons - v_row.id::text)::text, true);
  end if;

  if tg_op = 'INSERT' then
    -- Their own clock-in, or time they added for themselves: the entry is the record.
    if v_by is not null and v_by = new.user_id then
      return null;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.started_at is not distinct from old.started_at and new.ended_at is not distinct from old.ended_at
       and new.category is not distinct from old.category and new.visit_id is not distinct from old.visit_id
       and new.job_id is not distinct from old.job_id and new.notes is not distinct from old.notes then
      return null;
    end if;
  elsif not exists (select 1 from public.companies c where c.id = old.company_id) then
    -- The whole company is being deleted, and its records with it.
    return null;
  end if;

  -- What did it. The database's own writers are known by being on the way here.
  get diagnostics v_stack = pg_context;
  v_source := case
    when v_stack ~ '\mfinished_visit_clock\M' then 'finished_visit'
    when v_stack ~ '\m(clock_upkeep|stop_doubled_clocks)\M' then 'auto_stop'
    when v_stack ~ '\mone_running_clock\M' then 'next_clock'
    when v_stack ~ '\m(end_sub_clocks|sub_clock_off_visit)\M' then 'sub_off_clock'
    when tg_op = 'UPDATE' and new.geofence_out and not old.geofence_out then 'geofence'
    when tg_op = 'INSERT' and new.geofence_in then 'geofence'
    -- Its visit or job was deleted, and came off the entry with it (the foreign keys' set null).
    when tg_op = 'UPDATE' and ((old.visit_id is not null and new.visit_id is null and not exists (select 1 from public.visits v where v.id = old.visit_id))
                               or (old.job_id is not null and new.job_id is null and not exists (select 1 from public.jobs j where j.id = old.job_id))) then 'system'
    when private.ai_acting() then 'assistant'
    when v_by is null or pg_trigger_depth() > 1 then 'system'
    else 'person'
  end;

  -- The clock running its course: a running clock stopped or moved, its start as it was, by a tap
  -- or by the database. Anything Timesheets sends as an edit (a reason, even an empty one) is one.
  v_edit := not (tg_op = 'UPDATE' and not v_given and old.ended_at is null and new.started_at is not distinct from old.started_at);

  insert into public.time_entry_changes (company_id, entry_id, user_id, action, changed_by, source, reason,
    old_started_at, new_started_at, old_ended_at, new_ended_at, old_category, new_category,
    old_visit_id, new_visit_id, old_job_id, new_job_id, old_notes, new_notes, edit, entry_started_at)
  values (v_row.company_id, v_row.id, v_row.user_id,
    case tg_op when 'INSERT' then 'added' when 'UPDATE' then 'changed' else 'deleted' end, v_by, v_source, v_reason,
    old.started_at, new.started_at, old.ended_at, new.ended_at, old.category, new.category,
    old.visit_id, new.visit_id, old.job_id, new.job_id, old.notes, new.notes, v_edit, v_row.started_at);

  -- Told on the bell when someone else edits their time (its times or its type) or deletes it. A
  -- tap that stops their running clock (the crew clock, the office stopping it for them) is
  -- recorded above and not announced, and neither is a change to the note, visit or job alone.
  if v_by is not null and v_by <> v_row.user_id and v_source in ('person', 'assistant')
     and (tg_op = 'DELETE'
          or (tg_op = 'UPDATE' and v_edit and (v_given
                or new.started_at is distinct from old.started_at or new.ended_at is distinct from old.ended_at
                or new.category is distinct from old.category)))
     and exists (select 1 from public.memberships m where m.company_id = v_row.company_id and m.user_id = v_row.user_id and m.active) then
    select coalesce(c.timezone, 'UTC'), c.country into v_tz, v_country from public.companies c where c.id = v_row.company_id;
    v_body := case
      when old.ended_at is null then format('It was running since %s.', rtrim(private.date_text(old.started_at at time zone v_tz, 'FMHH12:MI AM', v_country), '.'))
      else format('It was %s to %s.', private.date_text(old.started_at at time zone v_tz, 'FMHH12:MI AM', v_country), rtrim(private.date_text(old.ended_at at time zone v_tz, 'FMHH12:MI AM', v_country), '.'))
    end;
    if tg_op = 'UPDATE' then
      v_body := v_body || E'\n' || case
        when new.ended_at is null then format('It''s now running since %s.', rtrim(private.date_text(new.started_at at time zone v_tz, 'FMHH12:MI AM', v_country), '.'))
        else format('It''s now %s to %s.', private.date_text(new.started_at at time zone v_tz, 'FMHH12:MI AM', v_country), rtrim(private.date_text(new.ended_at at time zone v_tz, 'FMHH12:MI AM', v_country), '.'))
      end;
      if new.category is distinct from old.category then
        v_body := v_body || E'\n' || format('It''s now marked as %s.', case new.category
          when 'visit' then 'a visit' when 'assessment' then 'an assessment' when 'drive' then 'driving'
          when 'shop' then 'shop time' when 'break' then 'a break' else 'other work' end);
      end if;
    end if;
    if v_reason is not null then
      -- One line, whatever they typed: the bell reads a body line by line.
      v_body := v_body || E'\n' || format('Why: %s', regexp_replace(v_reason, '\s+', ' ', 'g'));
    end if;
    insert into public.notifications (company_id, user_id, kind, title, body, link)
    values (v_row.company_id, v_row.user_id, 'time',
      left(format(case when tg_op = 'DELETE' then '%s deleted your time on %s' else '%s changed your time on %s' end,
        coalesce(nullif((select p.full_name from public.profiles p where p.user_id = v_by), ''), 'Someone'),
        private.date_text(old.started_at at time zone v_tz, 'Dy Mon FMDD', v_country)), 300),
      v_body, '/timesheets');
  end if;
  return null;
end $$;

alter policy sop_shares_people_only on public.sop_shares using (not (select private.ai_acting()));
alter policy chatgpt_plans_read on public.chatgpt_plans
  using (user_id = (select auth.uid()) and private.is_member(company_id) and not (select private.ai_acting()));

create index ai_usage_user_idx on public.ai_usage (user_id);
create index assistant_chats_company_idx on public.assistant_chats (company_id);

-- The policy changed above looks the person's companies up once per query, as every other policy does.
select private.fold_member_checks();

notify pgrst, 'reload schema';

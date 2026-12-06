-- Crewtavo's own AI chat gives crew lead or field crew access only, as an assistant connected from
-- outside does (20261123100600_assistant_prices_are_money.sql). The chat's invite, change-role and
-- restore tools held it to that in the API, but saving a custom role didn't, and the guard here still
-- asked only for an outside assistant's client_id, which the chat's requests don't carry: so the chat
-- could move a crew role to office level, and everyone who had it with it (private.sync_role_level).
--
-- As it was, asking private.ai_acting() instead, as 20261203100500_ai_chat_holds.sql did for the rest.
-- supabase/tests/ai_chat_guards_test.sql covers it.

create or replace function private.assistant_level_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_level text;
begin
  if not private.ai_acting() or not new.active then return new; end if;
  if tg_op = 'UPDATE' and old.active and new.role is not distinct from old.role and new.role_id is not distinct from old.role_id then return new; end if;
  v_level := coalesce((select r.base_role::text from public.company_roles r where r.id = new.role_id and r.company_id = new.company_id), new.role::text);
  if v_level not in ('crew_lead', 'field_crew') then
    raise exception 'An AI assistant only gives crew lead or field crew access. Give office or estimator access from Settings → People in Crewtavo.'
      using errcode = '42501';
  end if;
  return new;
end $$;

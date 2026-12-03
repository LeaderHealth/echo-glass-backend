-- Crewtavo's own AI chat (apps/api/src/routes/assistant.ts) runs its tools on the person's own
-- sign-in, which carries no assistant's client_id, so the database's guards against text an AI
-- reads (a client's note, a web form) didn't know an AI was acting. The chat now says so on every
-- request its tools make (the X-Crewtavo-AI: chat header, apps/api/src/lib/supabase.ts), and these
-- guards hold it as they hold an assistant connected from outside:
--
-- 1. An email or phone it adds or changes is marked as an assistant's (contact_from_assistant), and
--    an assistant's sends leave those out (20261123100900_addresses_an_assistant_added.sql).
-- 2. A rule that emails or texts clients is turned on, or changed while it's on, by a person.
-- 3. Of the company, it changes the details and the settings on Settings → Company, nothing else:
--    never how far AI may go, nor anyone's AI budget (settings.assistants).
--
-- Only those: what a connection lets an outside assistant change (private.assistant_may_change and
-- the guards built on it) is the chat's own menu, held in the API. A request from the browser can
-- send the header too: it only holds that request to the same rules, never loosens one.
--
-- supabase/tests/ai_chat_guards_test.sql covers it.

/** Whether an AI is acting on this request: an assistant connected from outside, or Crewtavo's own chat. */
create function private.ai_acting() returns boolean
language sql stable set search_path = '' as $$
  select private.assistant_client() is not null
    or coalesce(nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-crewtavo-ai', '') = 'chat'
$$;
revoke all on function private.ai_acting() from public;
grant execute on function private.ai_acting() to authenticated, service_role;

-- As in 20261123100900_addresses_an_assistant_added.sql, for the chat too.
create or replace function private.assistant_contact_mark() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.contact_from_assistant := private.ai_acting() and (new.email is not null or new.phone is not null);
  elsif (new.email, new.phone) is distinct from (old.email, old.phone) then
    new.contact_from_assistant := private.ai_acting();
  else
    new.contact_from_assistant := old.contact_from_assistant;
  end if;
  return new;
end $$;

create or replace function private.assistant_rule_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not private.ai_acting() or not new.enabled or not private.rule_messages_clients(new.actions) then return new; end if;
  if tg_op = 'INSERT' or not old.enabled or new.actions is distinct from old.actions or new.trigger is distinct from old.trigger or new.conditions is distinct from old.conditions then
    raise exception 'A rule that emails or texts clients is turned on, or changed while it''s on, in Crewtavo, where you can read what it sends. Save it turned off, then turn it on under Automations.'
      using errcode = '42501';
  end if;
  return new;
end $$;

-- As in 20261123100600_assistant_prices_are_money.sql, for the chat too. Its money is held by its own
-- menu in the API: assistant_may_change answers yes to any request that isn't an outside assistant's.
create or replace function private.assistant_company_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  details constant text[] := array['name', 'phone', 'email', 'website', 'address', 'timezone', 'settings', 'updated_at'];
  settings constant text[] := array['payment_terms_days', 'default_tax_rate', 'quote_valid_days', 'working_hours', 'branding', 'hub_tips', 'depot',
                                    'minimum_charge', 'late_fee', 'weather_rules'];
  -- What decides what clients pay, of those: money, which goes with invoices.
  v_money constant text[] := array['payment_terms_days', 'default_tax_rate', 'hub_tips', 'minimum_charge', 'late_fee'];
begin
  if not private.ai_acting() then return new; end if;
  if to_jsonb(new) - details is distinct from to_jsonb(old) - details
    or coalesce(new.settings, '{}') - settings is distinct from coalesce(old.settings, '{}') - settings
    or coalesce(new.settings -> 'branding', '{}') - 'color' is distinct from coalesce(old.settings -> 'branding', '{}') - 'color' then
    raise exception 'An AI assistant can change the company''s details and the settings on Settings → Company, nothing else.' using errcode = '42501';
  end if;
  if exists (select 1 from unnest(v_money) k where coalesce(new.settings, '{}') -> k is distinct from coalesce(old.settings, '{}') -> k)
    and not private.assistant_may_change('invoices', false) then
    raise exception 'This assistant can''t change payment terms, sales tax, the minimum charge, late fees or tips: they go with invoices. To let it, choose Invoices and payments for it, or give it Full access, in Crewtavo, under Settings → AI assistants.'
      using errcode = '42501';
  end if;
  return new;
end $$;

notify pgrst, 'reload schema';

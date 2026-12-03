-- What AI costs each business, answer by answer: the model, the tokens it read and wrote, and what
-- that came to in US dollars (packages/core/src/aiSpend.ts). The API writes a row for every answer
-- on the company's own Claude or OpenAI key, or the server's; an ask on someone's own ChatGPT plan
-- costs the company nothing and isn't here. user_id is empty for what no one asked for themselves
-- (an automation, checking a key).
--
-- An owner or admin sets each role's, and each person's, monthly budget (companies.settings
-- .assistants.budgets); once a person has spent theirs this month, the API asks no more on the
-- company's key for them (apps/api/src/services/aiSpend.ts). People see their own spending; owners
-- and admins see everyone's, under Settings → AI assistants.

create table public.ai_usage (
  id bigint generated always as identity primary key,
  company_id uuid not null references public.companies (id) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  model text not null,
  input_tokens integer not null default 0,
  cached_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric(12, 6) not null check (cost_usd >= 0),
  created_at timestamptz not null default now()
);
create index ai_usage_company_idx on public.ai_usage (company_id, user_id, created_at);

alter table public.ai_usage enable row level security;
create policy ai_usage_own on public.ai_usage for select to authenticated
  using (user_id = (select auth.uid()) and private.is_member(company_id));
create policy ai_usage_admin on public.ai_usage for select to authenticated
  using (private.has_role(company_id, '{owner,admin}'));

revoke all on public.ai_usage from anon;
revoke insert, update, delete on public.ai_usage from authenticated;
grant select on public.ai_usage to authenticated;

-- What each person has spent this month, in the business's own time zone: what row-level security
-- lets the asker see (their own, or everyone's for an owner or admin). p_user: one person only.
create function public.ai_spend_this_month(p_company uuid, p_user uuid default null)
returns table (user_id uuid, spent numeric)
language sql stable security invoker set search_path = '' as $$
  select u.user_id, sum(u.cost_usd)
  from public.ai_usage u
  join public.companies c on c.id = u.company_id
  where u.company_id = p_company
    and (p_user is null or u.user_id = p_user)
    and u.created_at >= date_trunc('month', now() at time zone c.timezone) at time zone c.timezone
  group by u.user_id
$$;
revoke all on function public.ai_spend_this_month(uuid, uuid) from public, anon;
grant execute on function public.ai_spend_this_month(uuid, uuid) to authenticated, service_role;

-- The new policies look the person's companies up once per query, as every other policy does.
select private.fold_member_checks();

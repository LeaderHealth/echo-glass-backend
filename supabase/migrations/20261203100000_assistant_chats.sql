-- Crewtavo's own AI chat (the Assistant page and the panel beside a record): each person's chats in
-- each business, and the messages in them. Only the person who started a chat sees it. The API
-- writes messages and new chats with the server's key, after checking the chat is theirs
-- (routes/assistant.ts); people rename, pin and delete their own chats directly.
--
-- An answer can be asked for again: each try is a message with the same reply_to (the question),
-- and `current` marks the one the conversation goes on from. `transcript` is what the AI service
-- needs to carry the conversation on (its tool calls and their results), in that service's shape;
-- `steps` and `changes` are what the page shows: the tools it used, and changes waiting for an OK.

create table public.assistant_chats (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '' check (length(title) <= 120),
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index assistant_chats_owner_idx on public.assistant_chats (user_id, company_id, updated_at desc);

create table public.assistant_messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.assistant_chats (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  reply_to uuid references public.assistant_messages (id) on delete cascade,
  current boolean not null default true,
  text text not null default '' check (length(text) <= 100000),
  -- A question: what the person had open ({ kind, id, label }), and what the AI was told with it
  -- (who's asking, the time, what it may change), kept to be told the same again.
  context jsonb,
  note text,
  steps jsonb not null default '[]'::jsonb,
  changes jsonb not null default '[]'::jsonb,
  state text not null default 'done' check (state in ('working', 'waiting', 'done', 'failed')),
  model text,
  -- json, not jsonb: kept exactly as the service sent it (the order of a tool call's fields included),
  -- so the conversation goes back to it unchanged.
  transcript json not null default '[]'::json,
  -- An answer waiting for an OK: the tool calls it made in that round, and the results of those that ran.
  pending json,
  created_at timestamptz not null default now(),
  check ((role = 'assistant') = (reply_to is not null))
);
create index assistant_messages_chat_idx on public.assistant_messages (chat_id, created_at);
create index assistant_messages_reply_idx on public.assistant_messages (reply_to);

alter table public.assistant_chats enable row level security;
alter table public.assistant_messages enable row level security;

-- Their own chats, in a business they're still on the team of.
create policy assistant_chats_own on public.assistant_chats for select to authenticated
  using (user_id = (select auth.uid()) and private.is_member(company_id));
create policy assistant_chats_own_update on public.assistant_chats for update to authenticated
  using (user_id = (select auth.uid()) and private.is_member(company_id))
  with check (user_id = (select auth.uid()) and private.is_member(company_id));
create policy assistant_chats_own_delete on public.assistant_chats for delete to authenticated
  using (user_id = (select auth.uid()));
create policy assistant_messages_own on public.assistant_messages for select to authenticated
  using (exists (select 1 from public.assistant_chats c where c.id = chat_id and c.user_id = (select auth.uid()) and private.is_member(c.company_id)));

revoke all on public.assistant_chats from anon;
revoke all on public.assistant_messages from anon;
revoke insert, update, delete on public.assistant_chats from authenticated;
grant select, delete on public.assistant_chats to authenticated;
grant update (title, pinned) on public.assistant_chats to authenticated;
revoke insert, update, delete on public.assistant_messages from authenticated;
grant select on public.assistant_messages to authenticated;

-- The new policies look the person's companies up once per query, as every other policy does.
select private.fold_member_checks();

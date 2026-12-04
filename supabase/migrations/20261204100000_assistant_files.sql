-- Photos and files sent with a question in Crewtavo's own AI chat (the Assistant page and its panel).
--
-- The browser stores each one in the person's own folder, <company>/ai-chat/<user>/, and the
-- question names them (assistant_messages.files: path, name, type and size of each, six at most).
-- The API reads them from there to show the AI with the question (services/assistantChat.ts).
--
--   storage.objects            only the person whose folder it is stores, reads or removes a file
--                              there: a chat is its person's own, the office's and owners' too
--                              (files_ai_chat_*, restrictive, over the rules every folder has)
--   assistant_messages.files   written by the API alone, as the rest of a message is
--   unused_ai_chat_files       the files there a day old that no message names (a question never
--                              sent, a chat since deleted), for the nightly upkeep to remove

alter table public.assistant_messages add column files jsonb not null default '[]'
  check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 6);
create index assistant_messages_files_idx on public.assistant_messages using gin (files jsonb_path_ops) where files <> '[]';

create policy files_ai_chat_read on storage.objects as restrictive for select to authenticated using (
  bucket_id <> 'files' or split_part(name, '/', 2) <> 'ai-chat' or split_part(name, '/', 3) = (select auth.uid())::text
);
create policy files_ai_chat_insert on storage.objects as restrictive for insert to authenticated with check (
  bucket_id <> 'files' or split_part(name, '/', 2) <> 'ai-chat' or split_part(name, '/', 3) = (select auth.uid())::text
);
create policy files_ai_chat_update on storage.objects as restrictive for update to authenticated
  using (bucket_id <> 'files' or split_part(name, '/', 2) <> 'ai-chat' or split_part(name, '/', 3) = (select auth.uid())::text)
  with check (bucket_id <> 'files' or split_part(name, '/', 2) <> 'ai-chat' or split_part(name, '/', 3) = (select auth.uid())::text);
create policy files_ai_chat_delete on storage.objects as restrictive for delete to authenticated using (
  bucket_id <> 'files' or split_part(name, '/', 2) <> 'ai-chat' or split_part(name, '/', 3) = (select auth.uid())::text
);

/**
 * The stored files in people's ai-chat folders, over a day old, that no message names: a row for
 * each company, as unrecorded_files (20261102000100_category_covers_kept.sql). The API removes them
 * (services/planFiles.ts tidyAiChatFiles).
 */
create function public.unused_ai_chat_files(p_limit integer default 1000)
returns table (company_id uuid, paths text[])
language sql stable security definer set search_path = '' as $$
  select x.company_id, array_agg(x.name order by x.name)
  from (
    select private.path_company(o.name) as company_id, o.name
    from storage.objects o
    where o.bucket_id = 'files'
      and split_part(o.name, '/', 2) = 'ai-chat'
      and o.created_at < now() - interval '1 day'
      and o.name !~ '(^|/)\.\.?(/|$)'
      and not exists (
        select 1 from public.assistant_messages m
        where m.files <> '[]' and m.files @> jsonb_build_array(jsonb_build_object('path', o.name)))
    limit least(greatest(coalesce(p_limit, 1000), 1), 1000)
  ) x
  group by x.company_id
$$;
revoke execute on function public.unused_ai_chat_files(integer) from public, anon, authenticated;
grant execute on function public.unused_ai_chat_files(integer) to service_role;

-- Team chat messages, and messages scheduled to send later, can be up to 20,000 characters (they were
-- 4,000). A long one folds in the app, with Show more. core CHAT_MAX_CHARS and the API's own check
-- (routes/chat.ts messageBody) say the same. Every row already fits the new checks.
--
-- A message's words in a notification (private.chat_plain, as 20261129104000_chat_together.sql) keep
-- what a backslash keeps as a word, without the backslash: formatting pasted in writes a "*" or "`"
-- that isn't formatting as "\*" or "\`", and a notification shows it as "*" or "`".

alter table public.chat_messages drop constraint chat_messages_body_check;
alter table public.chat_messages add constraint chat_messages_body_check check (length(body) <= 20000);

alter table public.chat_scheduled_messages drop constraint chat_scheduled_messages_body_check;
alter table public.chat_scheduled_messages add constraint chat_scheduled_messages_body_check check (length(body) <= 20000);

create or replace function private.chat_plain(p_company uuid, p_body text) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v text := p_body;
  r record;
  -- Stands in front of a character a backslash kept as a word, until the marks are taken out.
  v_kept constant text := chr(57344);
begin
  for r in select distinct x[1] as id from regexp_matches(p_body, '<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>', 'g') as t(x) loop
    v := replace(v, '<@' || r.id || '>', '@' || coalesce((select nullif(p.full_name, '') from public.profiles p where p.user_id = r.id::uuid), 'someone'));
  end loop;
  for r in select distinct x[1] as k from regexp_matches(p_body, '<@&([a-z_]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>', 'g') as t(x) loop
    v := replace(v, '<@&' || r.k || '>', '@' || coalesce(private.chat_role_label(p_company, r.k), 'role'));
  end loop;
  -- "\*" is a star, not a mark (core chatInline's escapes).
  v := regexp_replace(v, '\\([][\\`*_~()#>+.!|-])', v_kept || '\1', 'g');
  -- [words](address) keeps its words; bold, strikethrough and code marks go; so do a line's quote
  -- and heading marks.
  v := regexp_replace(v, '\[([^]\n]+)\]\((https?://|mailto:|tel:)[^)[:space:]]+\)', '\1', 'g');
  v := regexp_replace(v, '(?<!' || v_kept || ')(\*\*|__|~~|`)', '', 'g');
  v := regexp_replace(v, '^[ \t]*(>[ \t]?|#{1,3}[ \t]+)', '', 'gn');
  return replace(v, v_kept, '');
end $$;

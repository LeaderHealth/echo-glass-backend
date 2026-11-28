-- Team chat's checks, tightened.
--   * chat_message_guard (as 20261129100000_chat_files_and_audio.sql): a deleted job or replied-to
--     message clears its link with nothing else about the message changing; an edit that changes
--     anything else is checked in full (its mentions read again, its pin and edited time the
--     database's own, a reply in the same channel), and a message keeps its id.
--   * chat_scheduled_guard (as 20261129103600_chat_field_fixes.sql): the same.
--   * chat_read_mentions (as 20261019001600_team_chat.sql): a mention is of someone on the team or one
--     of the business's roles, at most 50 of each; a made-up one stays as words.
--   * claim_notification_deliveries (as 20261112000540_notifications_sent_then_marked.sql): a Team
--     chat notice whose message its person can no longer read isn't sent by push, email or text,
--     and every other kind of notice goes ahead of Team chat's, so a busy channel can't hold them up.
--   * A deleted message's notices go, and so do the notices from someone's direct conversations
--     when they leave the business (chat_direct_leave_company, as 20261129101400).

create or replace function private.chat_message_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_author boolean;
  v_manager boolean;
  v_bad boolean;
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.edited_at := null;
    new.deleted_at := null;
    new.pinned_at := null;
    new.pinned_by := null;
  else
    if (new.id, new.company_id, new.channel_id, new.author_id, new.created_at) is distinct from (old.id, old.company_id, old.channel_id, old.author_id, old.created_at) then
      raise exception 'A message can''t be moved or reassigned' using errcode = '42501';
    end if;
    if old.deleted_at is not null then
      raise exception 'That message was deleted' using errcode = '42501';
    end if;
    -- A deleted job or replied-to message clears its link here, and only that changes. (The search
    -- columns are worked out from the body after this, so they aren't compared.)
    if ((new.job_id is null and old.job_id is not null) or (new.reply_to is null and old.reply_to is not null))
       and (new.job_id is null or new.job_id = old.job_id) and (new.reply_to is null or new.reply_to = old.reply_to)
       and to_jsonb(new) - '{job_id,reply_to,search_text,search}'::text[] = to_jsonb(old) - '{job_id,reply_to,search_text,search}'::text[] then
      return new;
    end if;
    v_author := v_user is not null and v_user = old.author_id;
    v_manager := v_user is null or private.chat_can(old.channel_id, 'manage');
    if new.deleted_at is not null then
      if not (v_author or v_manager) then raise exception 'You can only delete your own messages' using errcode = '42501'; end if;
      new.deleted_at := now();
      new.body := '';
      new.attachments := '[]';
      new.job_id := null;
      new.mention_users := '{}';
      new.mention_roles := '{}';
      new.mention_all := false;
      new.pinned_at := null;
      new.pinned_by := null;
      return new;
    end if;
    if (new.attachments, new.job_id, new.reply_to) is distinct from (old.attachments, old.job_id, old.reply_to) then
      raise exception 'Files and links can''t be changed after sending' using errcode = '42501';
    end if;
    if new.pinned_at is distinct from old.pinned_at then
      if not v_manager then raise exception 'Only people who manage this channel can pin messages' using errcode = '42501'; end if;
      if new.pinned_at is null then new.pinned_by := null; else new.pinned_at := now(); new.pinned_by := v_user; end if;
    else
      new.pinned_by := old.pinned_by;
    end if;
    if new.body is distinct from old.body then
      if v_user is not null and not (v_author and private.chat_can(old.channel_id, 'post')) then
        raise exception 'You can only edit your own messages' using errcode = '42501';
      end if;
      new.edited_at := now();
    else
      new.edited_at := old.edited_at;
      new.mention_users := old.mention_users;
      new.mention_roles := old.mention_roles;
      new.mention_all := old.mention_all;
      return new;
    end if;
  end if;

  if length(trim(new.body)) = 0 and jsonb_array_length(new.attachments) = 0 and new.job_id is null then
    raise exception 'Write a message first' using errcode = '23514';
  end if;
  select exists (
    select 1 from jsonb_array_elements(new.attachments) a
    where jsonb_typeof(a) <> 'object'
       or coalesce(a ->> 'path', '') !~ ('^' || new.company_id || '/chat/' || new.channel_id || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(' || private.chat_file_endings() || ')$')
  ) into v_bad;
  if v_bad then
    raise exception 'Files must be uploaded to this channel first' using errcode = '22023';
  end if;
  if new.reply_to is not null and not exists (select 1 from public.chat_messages r where r.id = new.reply_to and r.channel_id = new.channel_id) then
    raise exception 'You can only reply to a message in the same channel' using errcode = '22023';
  end if;
  new := private.chat_read_mentions(new);
  return new;
end $$;

create or replace function private.chat_scheduled_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.id := gen_random_uuid();
    new.created_at := now();
    new.tries := 0;
    new.retry_at := null;
  else
    if (new.id, new.company_id, new.channel_id, new.author_id, new.created_at) is distinct from (old.id, old.company_id, old.channel_id, old.author_id, old.created_at) then
      raise exception 'A scheduled message can''t be moved or reassigned' using errcode = '42501';
    end if;
    -- A deleted job or replied-to message clears its link here (as chat_message_guard does), and only that changes.
    if ((new.job_id is null and old.job_id is not null) or (new.reply_to is null and old.reply_to is not null))
       and (new.job_id is null or new.job_id = old.job_id) and (new.reply_to is null or new.reply_to = old.reply_to)
       and to_jsonb(new) - '{job_id,reply_to}'::text[] = to_jsonb(old) - '{job_id,reply_to}'::text[] then
      return new;
    end if;
    -- Its tries are the server's to count.
    if (select auth.uid()) is not null then
      new.tries := old.tries;
      new.retry_at := old.retry_at;
    end if;
  end if;
  new.updated_at := now();
  if (tg_op = 'INSERT' or new.send_at is distinct from old.send_at) and (new.send_at <= now() or new.send_at > now() + interval '366 days') then
    raise exception 'Pick a time in the next year to send it' using errcode = '22023';
  end if;
  if length(trim(new.body)) = 0 and jsonb_array_length(new.attachments) = 0 and new.job_id is null then
    raise exception 'Write a message first' using errcode = '23514';
  end if;
  if exists (
    select 1 from jsonb_array_elements(new.attachments) a
    where jsonb_typeof(a) <> 'object'
       or coalesce(a ->> 'path', '') !~ ('^' || new.company_id || '/chat/' || new.channel_id || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(' || private.chat_file_endings() || ')$')
  ) then
    raise exception 'Files must be uploaded to this channel first' using errcode = '22023';
  end if;
  if new.reply_to is not null and not exists (select 1 from public.chat_messages r where r.id = new.reply_to and r.channel_id = new.channel_id) then
    raise exception 'You can only reply to a message in the same channel' using errcode = '22023';
  end if;
  return new;
end $$;

-- Mentions, read from the text. Only people on the team and the business's own roles, at most 50 of
-- each. @everyone needs the channel's manage right; a role that isn't open to mentions needs owner,
-- admin, office or a manager; anything else stays as plain text.
create or replace function private.chat_read_mentions(p_message public.chat_messages) returns public.chat_messages
language plpgsql stable security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_trusted boolean;
begin
  p_message.mention_users := coalesce((
    select array_agg(q.u) from (
      select t.u
      from (select distinct x[1]::uuid as u from regexp_matches(p_message.body, '<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>', 'g') as r(x)) t
      where exists (select 1 from public.memberships m where m.company_id = p_message.company_id and m.user_id = t.u and m.active)
      limit 50
    ) q
  ), '{}');
  p_message.mention_roles := coalesce((
    select array_agg(q.k) from (
      select t.k
      from (select distinct x[1] as k from regexp_matches(p_message.body, '<@&([a-z_]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>', 'g') as r(x)) t
      where t.k = any (enum_range(null::public.member_role)::text[])
         or exists (select 1 from public.company_roles cr where cr.company_id = p_message.company_id and cr.id::text = t.k)
      limit 50
    ) q
  ), '{}');
  p_message.mention_all := p_message.body ~ '(^|[^A-Za-z0-9_<])@everyone([^A-Za-z0-9_]|$)';
  if v_user is not null then
    v_trusted := private.chat_can(p_message.channel_id, 'manage');
    if p_message.mention_all and not v_trusted then p_message.mention_all := false; end if;
    if not (v_trusted or private.has_role(p_message.company_id, '{owner,admin,office}')) then
      p_message.mention_roles := coalesce((
        select array_agg(k) from unnest(p_message.mention_roles) as k where private.chat_mentionable(p_message.company_id, k)
      ), '{}');
    end if;
  end if;
  return p_message;
end $$;

-- Whether a Team chat notice's person can still read what it's about: the channel or conversation
-- in its link, and the message, not deleted. A notice without a channel in its link is theirs.
create or replace function private.chat_notice_readable(p_user uuid, p_link text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case
    when l.channel is null then true
    else coalesce((private.chat_rights(l.channel, p_user)).can_see, false)
      and (l.message is null or exists (select 1 from public.chat_messages m where m.id = l.message and m.channel_id = l.channel and m.deleted_at is null))
  end
  from (select
    substring(p_link from '^/chat/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})')::uuid as channel,
    substring(p_link from '[?&]message=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})')::uuid as message) l
$$;
revoke execute on function private.chat_notice_readable(uuid, text) from public;

create or replace function public.claim_notification_deliveries(p_min_age_seconds integer default 45, p_limit integer default 200)
returns setof public.notifications
language plpgsql security definer set search_path = '' as $$
declare v_token uuid := gen_random_uuid();
begin
  -- Too old to be worth sending (the server was off, or sending kept failing), or started 8 times
  -- without finishing: recorded as failed, not sent.
  update public.notifications n
     set delivery_failed_at = now(), delivery_token = null, delivery_locked_until = null,
         delivery_error = case when n.delivery_attempts >= 8 then coalesce(n.delivery_error, 'Stopped after 8 attempts')
                               else coalesce('Too old to send. ' || n.delivery_error, 'Too old to send') end
   where n.id in (
     select x.id from public.notifications x
      where x.delivered_at is null and x.delivery_failed_at is null
        and (x.delivery_locked_until is null or x.delivery_locked_until < now())
        and (x.delivery_attempts >= 8 or x.created_at < now() - private.notification_max_age(x.kind))
      order by x.created_at
      limit 1000
      for update skip locked);

  -- A Team chat notice its person can no longer read (the message deleted; the channel or
  -- conversation out of their reach; chat or direct messages switched off; they left): not sent.
  update public.notifications n
     set delivery_failed_at = now(), delivery_token = null, delivery_locked_until = null,
         delivery_error = 'Not sent: no longer theirs to read'
   where n.id in (
     select x.id from public.notifications x
      where x.kind = 'chat' and x.delivered_at is null and x.delivery_failed_at is null
        and (x.delivery_locked_until is null or x.delivery_locked_until < now())
        and x.created_at < now() - make_interval(secs => p_min_age_seconds)
        and not private.chat_notice_readable(x.user_id, x.link)
      order by x.created_at
      limit 1000
      for update skip locked);

  -- Every other kind first: a busy channel's notices can't hold up a schedule change.
  return query
  update public.notifications n
     set delivery_token = v_token, delivery_locked_until = now() + interval '5 minutes'
   where n.id in (
     select x.id from public.notifications x
      where x.delivered_at is null and x.delivery_failed_at is null
        and x.created_at < now() - make_interval(secs => p_min_age_seconds)
        and x.created_at >= now() - private.notification_max_age(x.kind)
        and (x.deliver_after is null or x.deliver_after <= now())
        and (x.delivery_locked_until is null or x.delivery_locked_until < now())
        and x.delivery_attempts < 8
      order by (x.kind = 'chat'), x.created_at
      limit least(greatest(p_limit, 1), 300)
      for update skip locked)
  returning n.*;
end $$;

-- A deleted message's notices go: its words leave the bell too, and it's no longer there to open.
create or replace function private.chat_notices_forget() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.notifications n
  where n.company_id = new.company_id and n.kind = 'chat'
    and substring(n.link from '[?&]message=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})') = new.id::text;
  return null;
end $$;
revoke execute on function private.chat_notices_forget() from public;
create trigger chat_notices_forget after update of deleted_at on public.chat_messages
  for each row when (new.deleted_at is not null and old.deleted_at is null) execute function private.chat_notices_forget();

create or replace function private.chat_direct_leave_company() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and not (old.active and not new.active) then return null; end if;
  update public.chat_channels c set direct_key = null
  where c.company_id = old.company_id and c.kind = 'direct' and c.direct_key is not null
    and exists (select 1 from public.chat_direct_members d where d.channel_id = c.id and d.user_id = old.user_id and d.left_at is null);
  update public.chat_direct_members d set left_at = now(), left_company = true
  where d.company_id = old.company_id and d.user_id = old.user_id and d.left_at is null;
  -- Their notices from those conversations go too, so being made active again brings none back.
  delete from public.notifications n
  where n.company_id = old.company_id and n.user_id = old.user_id and n.kind = 'chat'
    and substring(n.link from '^/chat/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})') in (
      select d.channel_id::text from public.chat_direct_members d where d.company_id = old.company_id and d.user_id = old.user_id and d.left_company);
  return null;
end $$;

-- Those already deleted, and those who already left.
delete from public.notifications n
where n.kind = 'chat'
  and substring(n.link from '[?&]message=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})')::uuid in (
    select m.id from public.chat_messages m where m.deleted_at is not null);
delete from public.notifications n
using public.chat_direct_members d
where n.kind = 'chat' and d.left_company and d.user_id = n.user_id and d.company_id = n.company_id
  and substring(n.link from '^/chat/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})') = d.channel_id::text;

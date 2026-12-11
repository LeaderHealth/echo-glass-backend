/**
 * Team chat: channels, messages, reactions, pins, who's read what, the live connection
 * (GET /chat/live) and, for owners and admins, Chat settings and the switch on Apps.
 *
 * Every read and write uses the signed-in person's own database client, so row-level security
 * decides what they can see and do (supabase/migrations/20261019001600_team_chat.sql). Writes come
 * through here rather than straight to the database so the people looking at a channel hear about
 * them at once (lib/chatHub.ts).
 */
import type { TablesUpdate } from "@crewtavo/core";
import { ADMINS, channelSlug, CHAT_COLORS, CHAT_MAX_CHARS, chatRoleKey, isChatColor, isRole, ROLE_LABELS, STAFF, type ChatColor, type Role } from "@crewtavo/core";
import { isReactionKind, orderReactions, reactionKind } from "@crewtavo/core/chatEmoji";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppEnv, Env } from "../env";
import { requireCompany, requireUser } from "../lib/auth";
import { forgetAudiences, onlineUsers, subscribe, toChannel, toCompany, toUser, type ChatEvent } from "../lib/chatHub";
import { channelKind, noteSeen } from "../lib/chatSeen";
import { IN_CHANNEL, threadSummaries } from "../lib/chatThreads";
import { dbError, HttpError, must, readJson, uuid } from "../lib/http";
import { reportError } from "../lib/monitoring";
import { allow } from "../lib/limit";
import { adminClient, type Db } from "../lib/supabase";
import { loadTranscripts, withTranscripts } from "../lib/chatWords";
import { afterMessage } from "../services/chatVoice";

export const chat = new Hono<AppEnv>();

/** A live connection lasts this long, then the browser opens a new one (with a fresh sign-in). */
const LIVE_MS = 10 * 60_000;
const PING_MS = 20_000;
/** Messages one person can send in a minute: far more than anyone types, few enough that no one floods everyone's notifications. */
const POSTS_PER_MINUTE = 30;
/** Events waiting for a tab that has stopped reading: past this, it's let go (it opens a new one when it reads again). */
const MOST_WAITING_BYTES = 1_000_000;
const PAGE = 50;

const OFF = "Team chat is turned off. An owner or admin can turn it on in Apps.";

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

export interface ChatPerson {
  id: string;
  name: string;
  avatar_color: string | null;
  /** Their photo in the files bucket, or null for initials. */
  avatar_url: string | null;
  role_key: string;
  role_label: string;
  color: ChatColor;
}

interface Attachment {
  path: string;
  name?: string;
  type?: string;
  size?: number;
  width?: number;
  height?: number;
  /** A voice note's length, in seconds. */
  duration?: number;
  /** A voice note's words: the phone's, or the server's transcript (words_by "server"). */
  words?: string;
  words_by?: "server";
}

export interface MessageRow {
  id: string;
  channel_id: string;
  author_id: string | null;
  body: string;
  attachments: unknown;
  job_id: string | null;
  reply_to: string | null;
  /** A thread reply's root (routes/chatThreads.ts), and whether it was also sent to the channel. */
  thread_root: string | null;
  also_in_channel: boolean;
  mention_users: string[];
  mention_roles: string[];
  mention_all: boolean;
  pinned_at: string | null;
  pinned_by: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface ChatReactionOut {
  kind: string;
  users: string[];
}

export interface ChatMessageOut extends Omit<MessageRow, "attachments"> {
  attachments: Attachment[];
  author: ChatPerson | null;
  reply: { id: string; author: string; body: string; deleted: boolean } | null;
  reactions: ChatReactionOut[];
  /** A message with replies in a thread: how many, the last one's time, and who replied. */
  thread: { replies: number; last_reply_at: string; people: ChatPerson[] } | null;
}

export const MESSAGE_COLUMNS = "id, channel_id, author_id, body, attachments, job_id, reply_to, thread_root, also_in_channel, mention_users, mention_roles, mention_all, pinned_at, pinned_by, edited_at, deleted_at, created_at";

const roleLabel = (key: string, custom: Map<string, string>) => (isRole(key) ? ROLE_LABELS[key] : custom.get(key) ?? "Team");

/** People by id, as chat shows them: name, and their role's label and color. */
export async function loadPeople(db: Db, companyId: string, ids: Iterable<string>): Promise<Map<string, ChatPerson>> {
  const wanted = [...new Set([...ids].filter(Boolean))];
  const out = new Map<string, ChatPerson>();
  if (!wanted.length) return out;
  const [members, profiles, roles, settings] = await Promise.all([
    db.from("memberships").select("user_id, role, role_id").eq("company_id", companyId).in("user_id", wanted),
    db.from("profiles").select("user_id, full_name, email, color, avatar_url").in("user_id", wanted),
    db.from("company_roles").select("id, name, base_role").eq("company_id", companyId),
    db.from("chat_role_settings").select("role, role_id, color").eq("company_id", companyId),
  ]);
  for (const r of [members, profiles, roles, settings]) if (r.error) throw dbError(r.error);
  const custom = new Map((roles.data ?? []).map((r) => [r.id, r.name]));
  const colorOf = (role: Role, roleId: string | null): ChatColor => {
    const rows = settings.data ?? [];
    const found = (roleId && rows.find((s) => s.role_id === roleId)) || rows.find((s) => s.role === role);
    return found && isChatColor(found.color) ? found.color : "default";
  };
  const profileOf = new Map((profiles.data ?? []).map((p) => [p.user_id, p]));
  for (const m of members.data ?? []) {
    const p = profileOf.get(m.user_id);
    const key = chatRoleKey(m.role, m.role_id);
    out.set(m.user_id, {
      id: m.user_id,
      name: p?.full_name || p?.email || "Someone",
      avatar_color: p?.color ?? null,
      avatar_url: p?.avatar_url ?? null,
      role_key: key,
      role_label: roleLabel(key, custom),
      color: colorOf(m.role, m.role_id),
    });
  }
  return out;
}

/**
 * Every reaction on these messages, a thousand at a time: the database answers at most that many
 * rows at once, and a busy page can have more (a dozen people, a dozen reactions each).
 */
async function reactionsOf(db: Db, messageIds: string[]) {
  const all: Array<{ message_id: string; user_id: string; kind: string; created_at: string }> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("chat_reactions")
      .select("message_id, user_id, kind, created_at")
      .in("message_id", messageIds)
      .order("created_at")
      .order("message_id")
      .order("user_id")
      .order("kind")
      .range(from, from + 999);
    if (error) return { data: null, error };
    all.push(...(data ?? []));
    if ((data ?? []).length < 1000) return { data: all, error: null };
  }
}

/** Messages with their authors, the message each replies to, and their reactions. */
export async function shapeMessages(db: Db, companyId: string, rows: MessageRow[]): Promise<ChatMessageOut[]> {
  if (!rows.length) return [];
  const replyIds = [...new Set(rows.map((r) => r.reply_to).filter((id): id is string => Boolean(id)))];
  const [reactions, replies, threads, words] = await Promise.all([
    reactionsOf(db, rows.map((r) => r.id)),
    replyIds.length ? db.from("chat_messages").select("id, author_id, body, deleted_at").in("id", replyIds) : Promise.resolve({ data: [], error: null }),
    threadSummaries(db, rows.filter((r) => !r.thread_root).map((r) => r.id)),
    loadTranscripts(db, rows.filter((r) => Array.isArray(r.attachments) && r.attachments.length).map((r) => r.id)),
  ]);
  if (reactions.error) throw dbError(reactions.error);
  if (replies.error) throw dbError(replies.error);
  const people = await loadPeople(db, companyId, [...rows.map((r) => r.author_id ?? ""), ...(replies.data ?? []).map((r) => r.author_id ?? ""), ...[...threads.values()].flatMap((t) => t.people)]);
  const replyOf = new Map((replies.data ?? []).map((r) => [r.id, r]));
  return rows.map((row) => {
    const reply = row.reply_to ? replyOf.get(row.reply_to) : null;
    return {
      ...row,
      attachments: withTranscripts(Array.isArray(row.attachments) ? (row.attachments as Attachment[]) : [], words.get(row.id)),
      author: row.author_id ? people.get(row.author_id) ?? null : null,
      reply: reply
        ? { id: reply.id, author: (reply.author_id && people.get(reply.author_id)?.name) || "Echo Glass", body: reply.deleted_at ? "" : reply.body.slice(0, 300), deleted: Boolean(reply.deleted_at) }
        : null,
      reactions: groupReactions((reactions.data ?? []).filter((r) => r.message_id === row.id)),
      thread: threadOut(threads.get(row.id), people),
    };
  });
}

function threadOut(summary: { replies: number; last_reply_at: string; people: string[] } | undefined, people: Map<string, ChatPerson>) {
  if (!summary) return null;
  return { replies: summary.replies, last_reply_at: summary.last_reply_at, people: summary.people.flatMap((id) => people.get(id) ?? []) };
}

/** Reactions by kind, who added each in the order they did: the quick ones first, then emoji as they came (core orderReactions). */
function groupReactions(rows: Array<{ user_id: string; kind: string }>): ChatReactionOut[] {
  const groups = new Map<string, string[]>();
  for (const row of rows) groups.set(row.kind, [...(groups.get(row.kind) ?? []), row.user_id]);
  return orderReactions([...groups].map(([kind, users]) => ({ kind, users })));
}

/** Whether the company has Team chat on: read with the server's key (the browser's role doesn't read the company's settings). */
export async function chatEnabled(env: Env, companyId: string): Promise<boolean> {
  return (await chatSwitches(env, companyId)).enabled;
}

/** Team chat's switches: chat itself, and direct messages (on unless an owner or admin turned them off). */
export async function chatSwitches(env: Env, companyId: string): Promise<{ enabled: boolean; direct: boolean }> {
  const { data, error } = await adminClient(env).from("companies").select("settings").eq("id", companyId).maybeSingle();
  if (error) throw dbError(error);
  const settings = (data?.settings ?? {}) as { team_chat?: { enabled?: boolean; direct_messages?: boolean } };
  return { enabled: settings.team_chat?.enabled === true, direct: settings.team_chat?.direct_messages !== false };
}

export async function requireOn(c: Context<AppEnv>) {
  if (!(await chatEnabled(c.env, c.var.companyId))) throw new HttpError(409, OFF);
}

export async function messageById(db: Db, id: string): Promise<MessageRow> {
  return must(await db.from("chat_messages").select(MESSAGE_COLUMNS).eq("id", id).maybeSingle(), "That message isn't here anymore.") as MessageRow;
}

/** Tell the channel, without holding up the answer to the person who made the change. */
export function publish(c: Context<AppEnv>, channelId: string, event: ChatEvent, options: { except?: string } = {}) {
  toChannel(adminClient(c.env), c.var.companyId, channelId, event, options).catch((error) => reportError(error, { feature: "chat-live" }));
}

/** A thread's root with its new count of replies, to everyone looking at its channel (after the answer, like publish). */
async function publishRoot(c: Context<AppEnv>, rootId: string) {
  const { data, error } = await c.var.db.from("chat_messages").select(MESSAGE_COLUMNS).eq("id", rootId).maybeSingle();
  if (error || !data) return;
  const [root] = await shapeMessages(c.var.db, c.var.companyId, [data as MessageRow]);
  publish(c, root.channel_id, { type: "message_updated", channel_id: root.channel_id, message: root });
}

/** Database refusals in words people understand. */
export function chatDbError(error: { message: string; code?: string }): HttpError {
  if (error.code === "42501" && /row-level security/i.test(error.message)) return new HttpError(403, "You can't post in this channel.");
  if (error.code === "42501" || error.code === "23514" || error.code === "22023") return new HttpError(error.code === "42501" ? 403 : 400, error.message);
  return dbError(error);
}

// ---------------------------------------------------------------------------------------------
// Everyone
// ---------------------------------------------------------------------------------------------

/** Chat for this person: on or off, their channels with what's new, and the roles to @mention. */
chat.get("/chat/state", requireUser, requireCompany(), async (c) => {
  const { db, companyId, userId, role } = c.var;
  const switches = await chatSwitches(c.env, companyId);
  if (!switches.enabled) return c.json({ enabled: false, direct_messages: false, channels: [], roles: [], me: null, people: {}, threads: { unread: 0, mentions: 0 } });
  const [overview, me, roles, settings, threads] = await Promise.all([
    db.rpc("chat_overview", { p_company: companyId }),
    db.from("memberships").select("role, role_id").eq("company_id", companyId).eq("user_id", userId).maybeSingle(),
    db.from("company_roles").select("id, name, base_role").eq("company_id", companyId).order("name"),
    db.from("chat_role_settings").select("role, role_id, color, mentionable, show_separately").eq("company_id", companyId),
    // The threads I follow: how many have new replies, and the mentions in them (routes/chatThreads.ts).
    db.rpc("chat_thread_counts", { p_company: companyId }),
  ]);
  for (const r of [overview, me, roles, settings, threads]) if (r.error) throw dbError(r.error);
  const threadCounts = (Array.isArray(threads.data) ? threads.data[0] : threads.data) as { unread: number; mentions: number } | undefined;
  const rows = settings.data ?? [];
  const settingFor = (level: Role | null, roleId: string | null) =>
    (roleId && rows.find((s) => s.role_id === roleId)) || rows.find((s) => s.role === level) || null;
  const roleList = [
    ...STAFF.map((level) => ({ key: level as string, label: ROLE_LABELS[level], custom: false, setting: settingFor(level, null) })),
    ...(roles.data ?? []).map((r) => ({ key: r.id, label: r.name, custom: true, setting: settingFor(r.base_role, r.id) })),
  ].map(({ setting, ...r }) => ({
    ...r,
    color: setting && isChatColor(setting.color) ? setting.color : "default",
    mentionable: setting?.mentionable ?? true,
    show_separately: setting?.show_separately ?? true,
  }));
  // The people in each direct conversation, to show their names and faces.
  const people = await loadPeople(db, companyId, (overview.data ?? []).flatMap((ch) => ch.people ?? []));
  return c.json({
    enabled: true,
    direct_messages: switches.direct,
    me: { user_id: userId, role_key: chatRoleKey(me.data?.role ?? role, me.data?.role_id ?? null), admin: ADMINS.includes(role) },
    channels: overview.data ?? [],
    roles: roleList,
    people: Object.fromEntries(people),
    threads: { unread: threadCounts?.unread ?? 0, mentions: threadCounts?.mentions ?? 0 },
  });
});

/** A page of messages, oldest first: the newest, those before `before`, or those around `around`. */
chat.get("/chat/channels/:id/messages", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const query = z
    .object({ before: z.iso.datetime({ offset: true }).optional(), around: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(PAGE) })
    .parse(c.req.query());
  const { db, companyId } = c.var;
  await requireOn(c);
  let rows: MessageRow[];
  let hasMore = false;
  if (query.around) {
    const target = await messageById(db, query.around);
    if (target.channel_id !== id) throw new HttpError(404, "That message isn't in this channel.");
    // A reply that's only in its thread: the page opens the thread there instead (a search result,
    // a saved message, a reminder or a copied link can point at one).
    if (target.thread_root && !target.also_in_channel) return c.json({ messages: [], has_more: false, thread_root: target.thread_root });
    const half = Math.floor(query.limit / 2);
    const [older, newer] = await Promise.all([
      db.from("chat_messages").select(MESSAGE_COLUMNS).eq("channel_id", id).or(IN_CHANNEL).lte("created_at", target.created_at).order("created_at", { ascending: false }).limit(half + 1),
      db.from("chat_messages").select(MESSAGE_COLUMNS).eq("channel_id", id).or(IN_CHANNEL).gt("created_at", target.created_at).order("created_at").limit(half),
    ]);
    const before = must(older) as MessageRow[];
    hasMore = before.length > half;
    rows = [...before.slice(0, half).reverse(), ...(must(newer) as MessageRow[])];
  } else {
    // Thread replies stay in their thread, unless they were also sent to the channel.
    let q = db.from("chat_messages").select(MESSAGE_COLUMNS).eq("channel_id", id).or(IN_CHANNEL).order("created_at", { ascending: false }).limit(query.limit + 1);
    if (query.before) q = q.lt("created_at", query.before);
    const page = must(await q) as MessageRow[];
    hasMore = page.length > query.limit;
    rows = page.slice(0, query.limit).reverse();
  }
  return c.json({ messages: await shapeMessages(db, companyId, rows), has_more: hasMore });
});

chat.get("/chat/channels/:id/pins", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const { db, companyId } = c.var;
  await requireOn(c);
  const rows = must(await db.from("chat_messages").select(MESSAGE_COLUMNS).eq("channel_id", id).not("pinned_at", "is", null).order("pinned_at", { ascending: false }).limit(50)) as MessageRow[];
  return c.json({ messages: await shapeMessages(db, companyId, rows) });
});

/** Who can see a channel, grouped the way the member list shows them, and who's online now. */
chat.get("/chat/channels/:id/members", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const { db, companyId } = c.var;
  await requireOn(c);
  const rows = must(await db.rpc("chat_members", { p_channel: id })) as Array<{
    user_id: string; full_name: string; avatar_color: string | null; role: Role; role_id: string | null; role_key: string; role_name: string; color: string; show_separately: boolean;
  }>;
  const online = new Set(onlineUsers(companyId));
  const photos = rows.length ? must(await db.from("profiles").select("user_id, avatar_url").in("user_id", rows.map((m) => m.user_id)).not("avatar_url", "is", null)) : [];
  const photoOf = new Map(photos.map((p) => [p.user_id, p.avatar_url]));
  return c.json({
    members: rows.map((m) => ({
      id: m.user_id,
      name: m.full_name,
      avatar_color: m.avatar_color,
      avatar_url: photoOf.get(m.user_id) ?? null,
      role: m.role,
      role_key: m.role_key,
      role_label: m.role_name,
      color: isChatColor(m.color) ? m.color : "default",
      show_separately: m.show_separately,
      online: online.has(m.user_id),
    })),
  });
});

export const messageBody = z.string().max(CHAT_MAX_CHARS, "Messages can be up to 20,000 characters.");
export const attachment = z.object({
  path: z.string().max(300),
  name: z.string().max(200).optional(),
  type: z.string().max(100).optional(),
  size: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  duration: z.number().nonnegative().max(3600).optional(),
  words: z.string().max(5000).optional(),
});

chat.post("/chat/channels/:id/messages", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const body = await readJson(
    c,
    z.object({
      // Chosen by the browser, so a message sent again after an answer that never arrived is the same one (features/chat/outbox.ts).
      id: uuid.optional(),
      body: messageBody.default(""),
      attachments: z.array(attachment).max(6).default([]),
      job_id: uuid.nullable().default(null),
      reply_to: uuid.nullable().default(null),
      thread_root: uuid.nullable().default(null),
      also_in_channel: z.boolean().default(false),
    }),
  );
  const { db, companyId, userId } = c.var;
  await requireOn(c);
  // Each message can notify a whole channel, so one person can't send a flood of them.
  if (!(await allow(c.env, `chat-post:${userId}`, POSTS_PER_MINUTE, 60))) {
    throw new HttpError(429, "That's a lot of messages at once. Wait a moment, then send it again.");
  }
  const { data, error } = await db
    .from("chat_messages")
    .insert({
      ...(body.id && { id: body.id }),
      company_id: companyId, channel_id: id, author_id: userId, body: body.body, attachments: body.attachments as never, job_id: body.job_id, reply_to: body.reply_to,
      thread_root: body.thread_root, also_in_channel: body.thread_root ? body.also_in_channel : false,
    })
    .select(MESSAGE_COLUMNS)
    .single();
  if (error) {
    // Sent before: the answer is that message, once, as long as it's theirs in this channel.
    if (error.code === "23505" && body.id) {
      const sent = (await db.from("chat_messages").select(MESSAGE_COLUMNS).eq("id", body.id).maybeSingle()).data as MessageRow | null;
      if (sent && sent.author_id === userId && sent.channel_id === id) return c.json({ message: (await shapeMessages(db, companyId, [sent]))[0] }, 200);
      throw new HttpError(409, "That message can't be sent again. Write it again.");
    }
    throw chatDbError(error);
  }
  const [message] = await shapeMessages(db, companyId, [data as MessageRow]);
  publish(c, id, { type: "message", channel_id: id, message });
  if (message.thread_root) publishRoot(c, message.thread_root).catch((error) => reportError(error, { feature: "chat-live" }));
  afterMessage(c, message);
  return c.json({ message }, 201);
});

chat.patch("/chat/messages/:id", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const body = await readJson(c, z.object({ body: messageBody }));
  const { db, companyId, userId } = c.var;
  await requireOn(c);
  const current = await messageById(db, id);
  if (current.author_id !== userId) throw new HttpError(403, "You can only edit your own messages.");
  const { data, error } = await db.from("chat_messages").update({ body: body.body }).eq("id", id).select(MESSAGE_COLUMNS).maybeSingle();
  if (error) throw chatDbError(error);
  if (!data) throw new HttpError(403, "You can only edit your own messages.");
  const [message] = await shapeMessages(db, companyId, [data as MessageRow]);
  publish(c, message.channel_id, { type: "message_updated", channel_id: message.channel_id, message });
  return c.json({ message });
});

chat.delete("/chat/messages/:id", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const { db, companyId } = c.var;
  await requireOn(c);
  const { data, error } = await db.from("chat_messages").update({ deleted_at: new Date().toISOString() }).eq("id", id).select(MESSAGE_COLUMNS).maybeSingle();
  if (error) throw chatDbError(error);
  if (!data) throw new HttpError(403, "You can only delete your own messages.");
  const [message] = await shapeMessages(db, companyId, [data as MessageRow]);
  publish(c, message.channel_id, { type: "message_updated", channel_id: message.channel_id, message });
  if (message.thread_root) publishRoot(c, message.thread_root).catch((error) => reportError(error, { feature: "chat-live" }));
  return c.json({ message });
});

chat.post("/chat/messages/:id/pin", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const body = await readJson(c, z.object({ pinned: z.boolean() }));
  const { db, companyId } = c.var;
  await requireOn(c);
  const { data, error } = await db.from("chat_messages").update({ pinned_at: body.pinned ? new Date().toISOString() : null }).eq("id", id).select(MESSAGE_COLUMNS).maybeSingle();
  if (error) throw chatDbError(error);
  if (!data) throw new HttpError(403, "Only people who manage this channel can pin messages.");
  const [message] = await shapeMessages(db, companyId, [data as MessageRow]);
  publish(c, message.channel_id, { type: "message_updated", channel_id: message.channel_id, message });
  return c.json({ message });
});

chat.post("/chat/messages/:id/reactions", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  // A quick reaction's key, or an emoji from core's list (👍 is the thumbs up already).
  const body = await readJson(c, z.object({ kind: z.string().max(40).transform(reactionKind).refine(isReactionKind, "Pick a reaction from the list."), on: z.boolean() }));
  const { db, userId } = c.var;
  await requireOn(c);
  const message = await messageById(db, id);
  if (body.on) {
    const { error } = await db.from("chat_reactions").upsert({ company_id: c.var.companyId, channel_id: message.channel_id, message_id: id, user_id: userId, kind: body.kind }, { onConflict: "message_id,user_id,kind", ignoreDuplicates: true });
    if (error) throw chatDbError(error);
  } else {
    const { error } = await db.from("chat_reactions").delete().match({ message_id: id, user_id: userId, kind: body.kind });
    if (error) throw chatDbError(error);
  }
  const rows = must(await db.from("chat_reactions").select("user_id, kind, created_at").eq("message_id", id).order("created_at"));
  const reactions = groupReactions(rows);
  publish(c, message.channel_id, { type: "reactions", channel_id: message.channel_id, message_id: id, reactions });
  return c.json({ reactions });
});

chat.post("/chat/channels/:id/read", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const { db, companyId, userId } = c.var;
  const { error } = await db.rpc("chat_mark_read", { p_channel: id });
  if (error) throw chatDbError(error);
  toUser(companyId, userId, { type: "read", channel_id: id });
  // "Seen by" in announcements and direct conversations (lib/chatSeen.ts).
  const kind = await channelKind(db, id);
  if (kind) noteSeen(adminClient(c.env), companyId, { id, kind }, userId, new Date().toISOString(), (e) => reportError(e, { feature: "chat-live" }));
  return c.json({ ok: true });
});

const lastTyping = new Map<string, number>();
chat.post("/chat/channels/:id/typing", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const { db, companyId, userId } = c.var;
  const key = `${userId}:${id}`;
  const now = Date.now();
  if (now - (lastTyping.get(key) ?? 0) < 2_500) return c.json({ ok: true });
  lastTyping.set(key, now);
  if (lastTyping.size > 5_000) lastTyping.clear();
  const visible = await db.from("chat_channels").select("id").eq("id", id).maybeSingle();
  if (visible.error) throw dbError(visible.error);
  if (!visible.data) return c.json({ ok: true });
  const person = (await loadPeople(db, companyId, [userId])).get(userId);
  publish(c, id, { type: "typing", channel_id: id, user_id: userId, name: person?.name ?? "Someone" }, { except: userId });
  return c.json({ ok: true });
});

/** A channel's topic: owners, admins and the channel's managers. */
chat.patch("/chat/channels/:id", requireUser, requireCompany(), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const body = await readJson(c, z.object({ topic: z.string().trim().max(300, "Keep the topic under 300 characters.") }));
  const { db, companyId } = c.var;
  await requireOn(c);
  const { data, error } = await db.from("chat_channels").update({ topic: body.topic || null }).eq("id", id).select("id").maybeSingle();
  if (error) throw chatDbError(error);
  if (!data) throw new HttpError(403, "Only people who manage this channel can change its topic.");
  forgetAudiences();
  toCompany(companyId, { type: "channels" });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------------------------
// The live connection
// ---------------------------------------------------------------------------------------------

/** Whether someone is still an active member of the team (not a subcontractor). A database hiccup keeps them on. */
async function stillOnTeam(admin: Db, companyId: string, userId: string): Promise<boolean> {
  const { data, error } = await admin.from("memberships").select("active, role").eq("company_id", companyId).eq("user_id", userId).maybeSingle();
  if (error) return true;
  return Boolean(data?.active && data.role !== "subcontractor");
}

/**
 * Server-sent events over a plain request (Railway passes them straight through; no extra
 * service). The browser reads it with fetch, so it can send the sign-in as a header, and opens a
 * new one when this one ends (every LIVE_MS, or when the network drops).
 */
chat.get("/chat/live", requireUser, requireCompany(), async (c) => {
  const { companyId, userId } = c.var;
  await requireOn(c);
  c.header("X-Accel-Buffering", "no");
  const admin = adminClient(c.env);
  return streamSSE(c, async (stream) => {
    let open = true;
    let waiting = 0;
    const end = () => {
      if (!open) return;
      open = false;
      stream.abort();
    };
    const send = (event: ChatEvent, data: string) => {
      if (!open) return;
      if (waiting > MOST_WAITING_BYTES) return end();
      waiting += data.length;
      stream.writeSSE({ event: event.type, data }).then(
        () => void (waiting -= data.length),
        () => void (open = false),
      );
    };
    const stop = subscribe(companyId, userId, send, end);
    stream.onAbort(() => {
      open = false;
      stop();
    });
    try {
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ type: "hello", online: onlineUsers(companyId) }), retry: 3000 });
      const until = Date.now() + LIVE_MS;
      while (open && Date.now() < until) {
        await stream.sleep(PING_MS);
        // Someone made inactive, or a subcontractor now, stops hearing the team at once.
        if (open && !(await stillOnTeam(admin, companyId, userId))) break;
        if (open) await stream.writeSSE({ event: "ping", data: "{}" });
      }
    } finally {
      open = false;
      stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Owners and admins: Chat settings, and the switch on Apps
// ---------------------------------------------------------------------------------------------

chat.post("/chat/enabled", requireUser, requireCompany(ADMINS, "apps"), async (c) => {
  const body = await readJson(c, z.object({ enabled: z.boolean() }));
  const { db, companyId } = c.var;
  const { data, error } = await db.rpc("chat_set_enabled", { p_company: companyId, p_enabled: body.enabled });
  if (error) throw chatDbError(error);
  forgetAudiences();
  toCompany(companyId, { type: "chat", enabled: Boolean(data) });
  return c.json({ enabled: Boolean(data) });
});

chat.get("/chat/settings", requireUser, requireCompany(ADMINS), async (c) => {
  const { db, companyId } = c.var;
  await requireOn(c);
  const [channels, rules, settings, roles, members, crews] = await Promise.all([
    // Direct conversations are their people's, not the business's to set up.
    db.from("chat_channels").select("id, kind, name, category, topic, crew_id, position, archived_at").eq("company_id", companyId).neq("kind", "direct").order("position").order("name"),
    db.from("chat_role_rules").select("channel_id, role, role_id, can_see, can_post, can_manage").eq("company_id", companyId),
    db.from("chat_role_settings").select("role, role_id, color, show_separately, mentionable, own_crew_only").eq("company_id", companyId),
    db.from("company_roles").select("id, name, description, base_role").eq("company_id", companyId).order("name"),
    db.from("memberships").select("user_id, role, role_id").eq("company_id", companyId).eq("active", true).neq("role", "subcontractor"),
    db.from("crews").select("id, name").eq("company_id", companyId).eq("active", true).order("name"),
  ]);
  for (const r of [channels, rules, settings, roles, members, crews]) if (r.error) throw dbError(r.error);
  const people = members.data ?? [];
  const ids = people.map((m) => m.user_id);
  const profiles = ids.length ? must(await db.from("profiles").select("user_id, full_name, email, color, avatar_url").in("user_id", ids)) : [];
  const nameOf = new Map(profiles.map((p) => [p.user_id, { name: p.full_name || p.email || "Someone", color: p.color, photo: p.avatar_url }]));
  const peopleFor = (key: string) =>
    people.filter((m) => chatRoleKey(m.role, m.role_id) === key).map((m) => ({ id: m.user_id, ...(nameOf.get(m.user_id) ?? { name: "Someone", color: null, photo: null }) }));
  return c.json({
    channels: (channels.data ?? []).map((ch) => ({ ...ch, archived: Boolean(ch.archived_at) })),
    rules: rules.data ?? [],
    settings: settings.data ?? [],
    roles: [
      ...STAFF.map((level) => ({ key: level as string, label: ROLE_LABELS[level], custom: false, base_role: level, description: null as string | null, people: peopleFor(level) })),
      ...(roles.data ?? []).map((r) => ({ key: r.id, label: r.name, custom: true, base_role: r.base_role, description: r.description, people: peopleFor(r.id) })),
    ],
    crews: crews.data ?? [],
    colors: CHAT_COLORS,
  });
});

// The team's levels: team chat has no place for subs (the database refuses rules for them).
const roleRef = { role: z.enum(STAFF as [Role, ...Role[]]).nullable().optional(), role_id: uuid.nullable().optional() };
chat.put("/chat/settings/roles", requireUser, requireCompany(ADMINS), async (c) => {
  const body = await readJson(
    c,
    z.object({
      settings: z.array(z.object({ ...roleRef, color: z.enum(CHAT_COLORS.map((x) => x.key) as [string, ...string[]]), show_separately: z.boolean(), mentionable: z.boolean(), own_crew_only: z.boolean() })).max(200),
      rules: z.array(z.object({ ...roleRef, channel_id: uuid, can_see: z.boolean(), can_post: z.boolean(), can_manage: z.boolean() })).max(20_000),
    }),
  );
  const refOk = (r: { role?: string | null; role_id?: string | null }) => Boolean(r.role) !== Boolean(r.role_id);
  if (!body.settings.every(refOk) || !body.rules.every(refOk)) throw new HttpError(400, "Each rule needs one role.");
  const { db, companyId } = c.var;
  const { error } = await db.rpc("chat_save_roles", { p_company: companyId, p_settings: body.settings as never, p_rules: body.rules.filter((r) => r.role !== "owner") as never });
  if (error) throw chatDbError(error);
  forgetAudiences();
  toCompany(companyId, { type: "channels" });
  return c.json({ ok: true });
});

chat.post("/chat/settings/channels", requireUser, requireCompany(ADMINS), async (c) => {
  const body = await readJson(
    c,
    z.object({
      name: z.string().trim().min(1, "Give the channel a name.").max(50, "Keep the name under 50 characters."),
      preset: z.enum(["everyone", "announcement", "office", "crew"]),
      category: z.string().trim().max(40).optional(),
      topic: z.string().trim().max(300).optional(),
      crew_id: uuid.nullable().optional(),
    }),
  );
  const { db, companyId } = c.var;
  await requireOn(c);
  const { data, error } = await db.rpc("chat_create_channel", {
    p_company: companyId,
    p_name: body.name,
    p_preset: body.preset,
    p_category: body.category ?? undefined,
    p_topic: body.topic ?? undefined,
    p_crew: body.crew_id ?? undefined,
  });
  if (error) throw error.code === "23505" ? new HttpError(409, "There's already a channel with that name.") : chatDbError(error);
  forgetAudiences();
  toCompany(companyId, { type: "channels" });
  return c.json({ id: data }, 201);
});

chat.patch("/chat/settings/channels/:id", requireUser, requireCompany(ADMINS), async (c) => {
  const id = uuid.parse(c.req.param("id"));
  const body = await readJson(
    c,
    z.object({
      name: z.string().trim().min(1).max(50).optional(),
      category: z.string().trim().min(1).max(40).optional(),
      topic: z.string().trim().max(300).nullable().optional(),
      position: z.number().int().min(0).max(100_000).optional(),
      archived: z.boolean().optional(),
    }),
  );
  const { db, companyId } = c.var;
  await requireOn(c);
  const current = must(await db.from("chat_channels").select("kind").eq("id", id).eq("company_id", companyId).neq("kind", "direct").maybeSingle(), "That channel isn't here anymore.");
  const patch: TablesUpdate<"chat_channels"> = {};
  if (body.name !== undefined) patch.name = current.kind === "announcement" ? body.name : channelSlug(body.name);
  if (body.category !== undefined) patch.category = body.category;
  if (body.topic !== undefined) patch.topic = body.topic || null;
  if (body.position !== undefined) patch.position = body.position;
  if (body.archived !== undefined) patch.archived_at = body.archived ? new Date().toISOString() : null;
  if (!Object.keys(patch).length) return c.json({ ok: true });
  const { error } = await db.from("chat_channels").update(patch).eq("id", id);
  if (error) throw error.code === "23505" ? new HttpError(409, "There's already a channel with that name.") : chatDbError(error);
  forgetAudiences();
  toCompany(companyId, { type: "channels" });
  return c.json({ ok: true });
});

/**
 * Team chat rules shared by the web app and the API. Messages keep mentions as tokens in their text
 * (the database reads them out of it, supabase/migrations/20261019001600_team_chat.sql):
 *   <@user id>   a person
 *   <@&role>     a role: an access level (field_crew) or a custom role's id
 *   @everyone    everyone who can see the channel (only its managers can ping with it)
 * People type and read "@Marcus Reyes"; the composer swaps names for tokens as it sends.
 */
import { msg } from "./i18n";
import { ROLE_LABELS, isRole, type Role } from "./roles";

/** Name colors a role can have in chat. The web app maps each to a light and a dark shade. */
export const CHAT_COLORS = [
  { key: "amber", label: "Amber" },
  { key: "orange", label: "Orange" },
  { key: "ruby", label: "Ruby" },
  { key: "purple", label: "Purple" },
  { key: "blue", label: "Blue" },
  { key: "teal", label: "Teal" },
  { key: "green", label: "Green" },
  { key: "default", label: "No color" },
] as const;
export type ChatColor = (typeof CHAT_COLORS)[number]["key"];
export const isChatColor = (value: unknown): value is ChatColor => CHAT_COLORS.some((c) => c.key === value);

/** Reactions: words people tap, not emoji. */
export const CHAT_REACTIONS = [
  { key: "thumbs_up", label: msg("Thumbs up") },
  { key: "on_it", label: msg("On it") },
  { key: "seen", label: msg("Seen") },
] as const;
export type ChatReaction = (typeof CHAT_REACTIONS)[number]["key"];
export const isChatReaction = (value: unknown): value is ChatReaction => CHAT_REACTIONS.some((r) => r.key === value);

/** Who a new channel is for, which sets its starting rules (chat_create_channel). */
export const CHANNEL_PRESETS = [
  { key: "everyone", label: "The whole team", hint: "Everyone can read and post." },
  { key: "announcement", label: "Announcements", hint: "Everyone reads. Owners, admins and the office post." },
  { key: "office", label: "The office", hint: "Owners, admins, office and estimators." },
  { key: "crew", label: "A crew", hint: "The crew's people, its lead and the office." },
] as const;
export type ChannelPreset = (typeof CHANNEL_PRESETS)[number]["key"];

/** The key a role goes by in chat: a custom role's id, else its access level. */
export const chatRoleKey = (role: Role, roleId: string | null | undefined): string => roleId || role;

/** "Crew lead" for an access level's key; custom roles carry their own names. */
export function levelLabel(key: string): string | null {
  return isRole(key) ? ROLE_LABELS[key] : null;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN = new RegExp(`<@(${UUID})>|<@&([a-z_]+|${UUID})>|(?<![A-Za-z0-9_<])@everyone(?![A-Za-z0-9_])`, "g");

export type MessagePart =
  | { kind: "text"; text: string }
  | { kind: "user"; id: string }
  | { kind: "role"; key: string }
  | { kind: "everyone" };

/** A message's text as plain text and mentions, for showing it. */
export function messageParts(body: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let last = 0;
  for (const match of body.matchAll(TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ kind: "text", text: body.slice(last, at) });
    if (match[1]) parts.push({ kind: "user", id: match[1] });
    else if (match[2]) parts.push({ kind: "role", key: match[2] });
    else parts.push({ kind: "everyone" });
    last = at + match[0].length;
  }
  if (last < body.length) parts.push({ kind: "text", text: body.slice(last) });
  return parts;
}

/** Someone or something that can be @mentioned, as the composer offers it. */
export interface Mentionable {
  /** What people see and type after @: "Marcus Reyes", "Field crew", "everyone". */
  label: string;
  token: string;
}

/** The most a message holds, in characters (the database's own check, 20261130100000_chat_longer_messages.sql). */
export const CHAT_MAX_CHARS = 20_000;

export const userToken = (id: string) => `<@${id}>`;
export const roleToken = (key: string) => `<@&${key}>`;
export const EVERYONE_TOKEN = "@everyone";

/** Message text with @names put back in, for editing it. */
export function toEditable(body: string, name: (part: Exclude<MessagePart, { kind: "text" }>) => string): string {
  return messageParts(body)
    .map((p) => (p.kind === "text" ? p.text : p.kind === "everyone" ? EVERYONE_TOKEN : `@${name(p)}`))
    .join("");
}

/**
 * Typed text with the @names someone picked turned into tokens. Longer names go first, so "@Sam
 * Ortiz" isn't read as "@Sam" with "Ortiz" after it. A name only counts as a whole word.
 */
export function fromEditable(text: string, picked: readonly Mentionable[]): string {
  let out = text;
  const unique = [...new Map(picked.map((m) => [m.label.toLowerCase(), m])).values()].sort((a, b) => b.label.length - a.label.length);
  for (const m of unique) {
    if (m.token === EVERYONE_TOKEN) continue;
    const escaped = m.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])@${escaped}(?![A-Za-z0-9_])`, "gi"), (_, before: string) => `${before}${m.token}`);
  }
  return out;
}

/** What a mention search after @ matches: names starting with what was typed, then anywhere in them. */
export function matchMentions<T extends Mentionable>(options: readonly T[], query: string, limit = 8): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return options.slice(0, limit);
  const starts = options.filter((o) => o.label.toLowerCase().startsWith(q) || o.label.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)));
  const inside = options.filter((o) => !starts.includes(o) && o.label.toLowerCase().includes(q));
  return [...starts, ...inside].slice(0, limit);
}

/** A text channel's name for a title, the way the database makes it: "North Crew!" -> north-crew. */
export function channelSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44)
    .replace(/-+$/g, "");
  return slug || "channel";
}

/** A message as one line of plain text: "@Marcus Reyes can you…". */
export function plainMessage(body: string, name: (part: Exclude<MessagePart, { kind: "text" }>) => string): string {
  return toEditable(body, name).replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------------------------
// Formatting: the Markdown people type in chat (or paste from a notes app or an AI chat)
// ---------------------------------------------------------------------------------------------

/** Words in a message, with their formatting. Mentions sit among them as they do in messageParts. */
export type ChatInline =
  | { kind: "text"; text: string }
  | { kind: "user"; id: string }
  | { kind: "role"; key: string }
  | { kind: "everyone" }
  | { kind: "bold" | "italic" | "strike"; children: ChatInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: ChatInline[] };

/** A message's lines: paragraphs keep each line break as it was typed, as a chat does. */
export type ChatBlock =
  | { kind: "paragraph"; lines: ChatInline[][] }
  | { kind: "heading"; children: ChatInline[] }
  | { kind: "quote"; blocks: ChatBlock[] }
  | { kind: "list"; ordered: boolean; start: number; items: ChatInline[][] }
  | { kind: "code"; text: string };

const SAFE_HREF = /^(?:https?:\/\/|mailto:|tel:)/i;
const BARE_URL = /https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]*_~]/y;
const LINK = /\[([^\]\n]{1,1000})\]\(([^)\s]{1,2000})\)/y;
const MENTION = new RegExp(TOKEN.source, "y");
const ESCAPABLE = /[\\`*_~[\]()#>+\-.!|]/;
const WORD = /[\p{L}\p{N}_]/u;

/**
 * Where a run marked with `mark` closes, after `from`: not just after a space, nor (for "_") inside a word.
 * `none` remembers, for each mark, the earliest place a search found no close: none closes after a later
 * place either, so a line of thousands of marks that never close ("*a *a *a …") is read once, not once
 * for each mark.
 */
function closing(src: string, mark: string, from: number, none: Map<string, number>): number {
  const known = none.get(mark);
  if (known !== undefined && from >= known) return -1;
  for (let at = src.indexOf(mark, from); at !== -1; at = src.indexOf(mark, at + 1)) {
    if (at === from || /\s/.test(src[at - 1])) continue;
    if (mark.length === 1 && src[at + 1] === mark) {
      at += 1; // "**" is bold's, not the end of an italic run.
      continue;
    }
    if (mark === "_" && WORD.test(src[at + 1] ?? "")) continue;
    // "***" closes italics inside bold: bold's "**" are the last two.
    while (src[at + mark.length] === mark[0]) at += 1;
    return at;
  }
  none.set(mark, Math.min(from, known ?? from));
  return -1;
}

/** How deep formatting goes inside formatting: below it, the marks are words. Thousands of "**" in a row can't run the browser out of stack. */
const MOST_NESTED = 12;

/** Bold (**, __), italics (*, _), strikethrough (~~), `code`, [links](https://…), bare links and mentions in a line. `depth`: how many marks it's inside. */
export function chatInline(src: string, depth = 0): ChatInline[] {
  if (depth > MOST_NESTED) return src ? [{ kind: "text", text: src }] : [];
  const out: ChatInline[] = [];
  const none = new Map<string, number>();
  // Where the next "]", "](" and line break are, and a "](" known to make no link. A link's words
  // run from its "[" to the first "]" on that line, so the pattern is tried only where that "]" is a
  // "](", and once its address is found to make no link, no "[" before the same "](" is tried again.
  const after = (mark: string, from: number) => {
    const at = src.indexOf(mark, from);
    return at === -1 ? Infinity : at;
  };
  let bracket = -1;
  let middle = -1;
  let newline = -1;
  let paren = -1;
  let space = -1;
  let noLink = -1;
  const SPACE = /\s/g;
  let text = "";
  const push = (node: ChatInline) => {
    if (text) out.push({ kind: "text", text });
    text = "";
    out.push(node);
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const prev = src[i - 1] ?? "";
    if (c === "\\" && ESCAPABLE.test(src[i + 1] ?? "")) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        push({ kind: "code", text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (c === "<" || c === "@") {
      MENTION.lastIndex = i;
      const m = MENTION.exec(src);
      if (m) {
        push(m[1] ? { kind: "user", id: m[1] } : m[2] ? { kind: "role", key: m[2] } : { kind: "everyone" });
        i += m[0].length;
        continue;
      }
    }
    if (c === "h" && !WORD.test(prev)) {
      BARE_URL.lastIndex = i;
      const m = BARE_URL.exec(src);
      if (m) {
        push({ kind: "link", href: m[0], children: [{ kind: "text", text: m[0] }] });
        i += m[0].length;
        continue;
      }
    }
    if (c === "[") {
      if (bracket < i) bracket = after("]", i);
      if (middle < i) middle = after("](", i);
      if (newline < i) newline = after("\n", i);
      // Its address runs from "](" to the next ")", with no space in it.
      if (middle !== Infinity && paren < middle + 2) paren = after(")", middle + 2);
      if (middle !== Infinity && space < middle + 2) {
        SPACE.lastIndex = middle + 2;
        space = SPACE.exec(src)?.index ?? Infinity;
      }
      const address = paren - middle - 2;
      let m: RegExpExecArray | null = null;
      if (bracket === middle && middle < newline && middle !== noLink && middle - i >= 2 && middle - i <= 1001 && address >= 1 && address <= 2000 && paren < space) {
        LINK.lastIndex = i;
        m = LINK.exec(src);
        if (!m || !SAFE_HREF.test(m[2])) {
          noLink = middle;
          m = null;
        }
      }
      if (m) {
        // A link's words can't hold another link ("[https://a](https://b)"): those are words here.
        const unlink = (nodes: ChatInline[]): ChatInline[] => nodes.flatMap((n) => (n.kind === "link" ? unlink(n.children) : "children" in n ? [{ ...n, children: unlink(n.children) }] : [n]));
        push({ kind: "link", href: m[2], children: unlink(chatInline(m[1], depth + 1)) });
        i += m[0].length;
        continue;
      }
    }
    const pair = src.slice(i, i + 2);
    if ((pair === "**" || pair === "__" || pair === "~~") && src[i + 2] && !/\s/.test(src[i + 2]) && !(pair === "__" && WORD.test(prev))) {
      const end = closing(src, pair, i + 2, none);
      if (end > i + 2) {
        push({ kind: pair === "~~" ? "strike" : "bold", children: chatInline(src.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }
    if ((c === "*" || c === "_") && src[i + 1] && !/\s/.test(src[i + 1]) && src[i + 1] !== c && !(c === "_" && WORD.test(prev))) {
      const end = closing(src, c, i + 1, none);
      if (end > i + 1) {
        push({ kind: "italic", children: chatInline(src.slice(i + 1, end), depth + 1) });
        i = end + 1;
        continue;
      }
    }
    text += c;
    i += 1;
  }
  if (text) out.push({ kind: "text", text });
  return out;
}

const FENCE = /^\s*```/;
const HEADING = /^\s{0,3}#{1,3}[ \t]+(.*)$/;

/**
 * A line's heading words: after "#", "##" or "###" and a space, without the spaces at the end or a
 * closing run of "#" after a space ("## Notes ##"), but keeping one that ends a word ("# Learn C#").
 * Read with plain loops, so a line of any length is read once.
 */
function headingWords(line: string): string | null {
  const m = HEADING.exec(line);
  if (!m) return null;
  const words = m[1];
  const space = (at: number) => at >= 0 && /\s/.test(words[at]);
  let end = words.length;
  while (space(end - 1)) end -= 1;
  let hashes = end;
  while (hashes > 0 && words[hashes - 1] === "#") hashes -= 1;
  if (hashes < end && (hashes === 0 || space(hashes - 1))) {
    end = hashes;
    while (space(end - 1)) end -= 1;
  }
  return end > 0 ? words.slice(0, end) : null;
}
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ITEM = /^\s*(?:([-*+•])|(\d{1,3})[.)])\s+(.*)$/;

/** How many quotes deep a quote goes: further ">" are words. */
const MOST_QUOTED = 4;

/** A message's text as blocks to show: paragraphs, short headings, quotes, bulleted and numbered lists and code. `depth`: how many quotes it's inside. */
export function chatBlocks(body: string, depth = 0): ChatBlock[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ChatBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", lines: paragraph.map((l) => chatInline(l)) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !FENCE.test(lines[i])) code.push(lines[i]);
      // The first line after the fence may name the language ("```js"): it isn't shown.
      blocks.push({ kind: "code", text: code.join("\n").replace(/^\n+|\n+$/g, "") });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = headingWords(line);
    if (heading !== null) {
      flush();
      blocks.push({ kind: "heading", children: chatInline(heading) });
      continue;
    }
    if (depth < MOST_QUOTED && QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) quoted.push(QUOTE.exec(lines[i])![1]);
      i -= 1;
      blocks.push({ kind: "quote", blocks: chatBlocks(quoted.join("\n"), depth + 1) });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      flush();
      const ordered = !item[1];
      const list = { kind: "list" as const, ordered, start: ordered ? Number(item[2]) : 1, items: [] as ChatInline[][] };
      let texts: string[] = [];
      for (; i < lines.length; i++) {
        const next = ITEM.exec(lines[i]);
        if (next && !next[1] === ordered) texts.push(next[3]);
        // A line under an item, indented, carries on that item.
        else if (texts.length && /^\s+\S/.test(lines[i]) && !next) texts[texts.length - 1] += `\n${lines[i].trim()}`;
        else break;
      }
      i -= 1;
      list.items = texts.map((l) => chatInline(l));
      texts = [];
      blocks.push(list);
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** A message as plain text with its formatting marks taken out, for a one-line preview: "@Marcus Reyes the gate code is 4411". */
export function chatPlainText(body: string, name: (part: Exclude<MessagePart, { kind: "text" }>) => string): string {
  const inline = (nodes: ChatInline[]): string =>
    nodes
      .map((n) => (n.kind === "text" || n.kind === "code" ? n.text : n.kind === "everyone" ? EVERYONE_TOKEN : n.kind === "user" || n.kind === "role" ? `@${name(n)}` : inline(n.children)))
      .join("");
  const block = (b: ChatBlock): string =>
    b.kind === "paragraph" ? b.lines.map(inline).join(" ") : b.kind === "heading" ? inline(b.children) : b.kind === "quote" ? b.blocks.map(block).join(" ") : b.kind === "list" ? b.items.map(inline).join(" ") : b.text;
  return chatBlocks(body).map(block).join(" ").replace(/\s+/g, " ").trim();
}

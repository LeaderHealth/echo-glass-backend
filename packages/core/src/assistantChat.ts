/**
 * Crewtavo's own AI chat (the Assistant page, and its panel beside a record): what the person lets
 * it do in a chat, the models it can answer with, and what a message carries. The API
 * (routes/assistant.ts, services/assistantChat.ts) and the page share these.
 *
 * Whatever is chosen, it never does more than the person's own role allows (it runs as them), nor
 * past the limit an owner or admin set for their role (AiLimit), and an owner or admin can keep it
 * to looking things up, or turn it off, for everyone under Settings → AI assistants.
 */
import { isMoneyArea, type AiLimit, type AssistantArea } from "./assistants";

/**
 * How far it goes on its own. Look only offers it nothing that changes; Ask first puts every change
 * in front of the person to OK; Make changes asks only before deleting or anything with money;
 * chosen areas change there and ask about the rest; Full access asks only before sending a
 * campaign (chatAlwaysAsks). Below Full access, what reaches people outside the business waits too.
 * Whatever the level, the database holds the chat to the guards it holds every AI to: it sends
 * nothing to an address an AI put on file, and a rule that emails or texts clients is turned on by
 * a person (20261203100300_ai_chat_guards.sql).
 */
export type ChatLevel = "read" | "ask" | "changes" | "areas" | "full";
export const CHAT_LEVELS: readonly ChatLevel[] = ["read", "ask", "changes", "areas", "full"];
export interface ChatAccess {
  level: ChatLevel;
  /** What it changes without asking when the level is "areas". */
  areas: AssistantArea[];
}
export const DEFAULT_CHAT_ACCESS: ChatAccess = { level: "ask", areas: [] };

/** The levels a role's limit (assistants.ts AiLimit) leaves in the chat, the highest last. Under Make changes, chosen areas leave money out. */
export const CHAT_LEVELS_UNDER: Record<AiLimit, readonly ChatLevel[]> = {
  off: [],
  read: ["read"],
  ask: ["read", "ask"],
  changes: ["read", "ask", "areas", "changes"],
  full: ["read", "ask", "areas", "changes", "full"],
};

/** Whether a change it makes runs straight away; otherwise it waits in "Needs your OK". */
export function runsWithoutAsking(access: ChatAccess, area: AssistantArea, deleting = false): boolean {
  if (access.level === "full") return true;
  if (access.level === "changes") return !deleting && !isMoneyArea(area);
  if (access.level === "areas") return !deleting && access.areas.includes(area);
  return false;
}

/**
 * Changes that reach someone outside the business, or the public: sending to a client (answering
 * their request to move a visit emails them), posting, inviting someone, and turning a rule on (from
 * then on it acts by itself). So do the words clients read on what's sent to them later and on the
 * business's public forms: document terms, contract sections, booking forms, and the company's name
 * and contact details (CLIENT_FACING_DETAILS), whose email is the reply-to on every quote and
 * invoice. Below Full access they wait for an OK whatever the level lets it change on its own, so
 * nothing an AI read somewhere goes out, or into what goes out, without the person seeing it.
 */
export const CHAT_REACHES_OUT: readonly string[] = [
  "send_quote", "send_invoice", "send_reminders", "send_campaign", "request_review", "request_referral", "reply_to_review", "create_social_post", "invite_person",
  "answer_change_request", "save_document_template", "save_contract_section", "save_booking_form",
];
/** Of update_company_settings, what clients see: on every quote, invoice and email, and as where their replies go. */
export const CLIENT_FACING_DETAILS: readonly string[] = ["name", "phone", "email", "website", "address"];
/** What waits for an OK even at Full access: a campaign goes to many clients at once, and can't be taken back. */
export const FULL_ACCESS_ASKS: readonly string[] = ["send_campaign"];
export function chatAlwaysAsks(level: ChatLevel, tool: string, input: unknown): boolean {
  if (level === "full") return FULL_ACCESS_ASKS.includes(tool);
  const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  return (
    CHAT_REACHES_OUT.includes(tool) ||
    (tool === "save_automation" && given.enabled === true) ||
    (tool === "update_company_settings" && CLIENT_FACING_DETAILS.some((field) => Object.hasOwn(given, field)))
  );
}

/** How long it thinks before answering. */
export type ChatThinking = "off" | "standard" | "extended";
export const CHAT_THINKING: readonly ChatThinking[] = ["off", "standard", "extended"];

/** "plan": the person's own ChatGPT plan (Apps → ChatGPT), which answers only their own chats. */
export type ChatService = "claude" | "chatgpt" | "openrouter" | "ollama" | "plan";
export interface ChatModel {
  id: string;
  service: ChatService;
  name: string;
  about: string;
  /** OpenRouter's models, which come from many makers: who made it, how much conversation it takes (tokens), and its price in US dollars per million tokens read and written (null where OpenRouter picks the model, and the price with it). */
  maker?: string;
  context?: number;
  price?: { in: number; out: number } | null;
  /** What it can't be given with a question. Left out, it takes photos and PDFs both, as Claude's and OpenAI's models do. */
  cant?: Array<"photos" | "pdfs">;
  /** A name the company gave a model (an alias, "alias:<key>"): the real model behind it. The chat shows only the name. */
  target?: { id: string; name: string };
}

/** Ollama's models are kept as "ollama:" and the name Ollama gives them ("ollama:qwen3:8b"), since those names look like anyone's. */
export const OLLAMA_MODEL = "ollama:";
export const isOllamaModel = (id: string | null | undefined): boolean => typeof id === "string" && id.startsWith(OLLAMA_MODEL);
/** A ChatGPT plan's models are kept as "plan:" and OpenAI's slug ("plan:gpt-6.1-sol"), apart from the same model on the company's key. */
export const PLAN_MODEL = "plan:";
export const isPlanModel = (id: string | null | undefined): boolean => typeof id === "string" && id.startsWith(PLAN_MODEL);
/** OpenRouter's models are "maker/model"; Claude's and OpenAI's own ids never hold a slash. */
export const isRouterModel = (id: string | null | undefined): boolean => typeof id === "string" && id.includes("/") && !isOllamaModel(id) && !isPlanModel(id);

/**
 * A photo or file sent with a question (assistant_messages.files). It's stored in the person's own
 * folder, <company>/ai-chat/<user>/, which only they read; the AI is shown it with the question.
 */
export interface ChatFile {
  path: string;
  name: string;
  type: string;
  size: number;
}
/** The most sent with one question, and the largest each may be (a photo is shrunk before it's stored). */
export const CHAT_FILES_MOST = 6;
export const CHAT_FILE_BYTES = 10 * 1024 * 1024;
export const CHAT_PHOTO_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];
/** Files read as words, by their ending: a browser's own guess at a type differs from one computer to the next. */
export const CHAT_TEXT_ENDINGS: readonly string[] = ["txt", "md", "csv", "tsv", "json", "xml", "html", "log", "yaml", "yml"];
export type ChatFileKind = "photo" | "pdf" | "text";
const ending = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");
/** What a file is to the chat, by its type and name; null for one it can't take (a Word file, a spreadsheet, a video). */
export function chatFileKind(file: { name: string; type: string }): ChatFileKind | null {
  if (CHAT_PHOTO_TYPES.includes(file.type)) return "photo";
  if (file.type === "application/pdf" || (!file.type && ending(file.name) === "pdf")) return "pdf";
  if (CHAT_TEXT_ENDINGS.includes(ending(file.name)) && !file.type.startsWith("image/") && !file.type.startsWith("video/") && !file.type.startsWith("audio/")) return "text";
  return null;
}
/** Whether a model can be given a file of this kind. Every model reads words. */
export const modelTakes = (model: Pick<ChatModel, "cant"> | null | undefined, kind: ChatFileKind): boolean => kind === "text" || !model?.cant?.includes(kind === "photo" ? "photos" : "pdfs");

/** The models an owner or admin keeps everyone's chats to (companies.settings.assistants.models, a list of model ids); null for every model. */
export function chatModelsAllowed(assistants: { models?: unknown } | null | undefined): string[] | null {
  const list = Array.isArray(assistants?.models) ? assistants.models.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 160).slice(0, 500) : [];
  return list.length ? list : null;
}

/**
 * The company's own names for models (companies.settings.assistants.aliases), set by an owner or
 * admin: with any, the chat offers these names and nothing else. Each person's pick is kept as the
 * name ("alias:<key>"), so pointing a name at another model moves everyone at once.
 */
export interface ChatAlias {
  /** Made when the name is added and kept when it's renamed. */
  key: string;
  name: string;
  about: string;
  /** The real model's id. */
  model: string;
}
export const ALIAS_MODEL = "alias:";
export const CHAT_ALIASES_MOST = 12;
export function chatAliases(assistants: { aliases?: unknown } | null | undefined): ChatAlias[] {
  const list = Array.isArray(assistants?.aliases) ? (assistants.aliases as Array<Partial<Record<keyof ChatAlias, unknown>> | null>) : [];
  const keys = new Set<string>();
  return list
    .flatMap((a) => {
      const text = (v: unknown, most: number) => (typeof v === "string" && v.trim().length <= most ? v.trim() : null);
      const key = typeof a?.key === "string" && /^[a-z0-9-]{1,40}$/.test(a.key) ? a.key : null;
      const name = text(a?.name, 40);
      const model = text(a?.model, 160);
      if (!key || !name || !model || keys.has(key)) return [];
      keys.add(key);
      return [{ key, name, about: text(a?.about, 120) ?? "", model }];
    })
    .slice(0, CHAT_ALIASES_MOST);
}

/** The Claude models it offers, best first. ChatGPT's come from the company's key (Apps → ChatGPT). */
export const CLAUDE_CHAT_MODELS: readonly ChatModel[] = [
  { id: "claude-opus-5-5", service: "claude", name: "Opus 5.5", about: "Best for big jobs: quotes, reports, setting things up" },
  { id: "claude-sonnet-5-5", service: "claude", name: "Sonnet 5.5", about: "Quick and capable, for most asks" },
  { id: "claude-haiku-5-5", service: "claude", name: "Haiku 5.5", about: "Fastest, for quick look-ups" },
];
export const DEFAULT_CLAUDE_CHAT_MODEL = "claude-sonnet-5-5";

/** What the person had open when they asked ("Job #1042 · Smith roof repair"). */
export type ChatContextKind = "job" | "client" | "quote" | "invoice" | "request";
export interface ChatContext {
  kind: ChatContextKind;
  id: string;
  label: string;
}

/** A tool it used while answering, as the page lists them ("Looked at the schedule"). */
export interface ChatStep {
  tool: string;
  label: string;
  ok: boolean;
  /** It changed something (rather than looked something up). */
  changed?: boolean;
}

/** A change it wants to make, shown in "Needs your OK" until the person decides. */
export interface ChatChange {
  id: string;
  tool: string;
  /** What kind of change it is ("Scheduled a visit" as "Schedule a visit"). */
  label: string;
  /** Its own words for exactly what it will do. */
  summary: string;
  /** The details it would be made with, as label and value. */
  details: Array<[string, string]>;
  state: "waiting" | "done" | "skipped" | "failed";
  /** Why it failed, when it did. */
  note?: string;
}

/** What it thought before answering, folded under "Thought for 12s": the service's summary of it, and how long. */
export interface ChatThought {
  text: string;
  ms: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  reply_to: string | null;
  current: boolean;
  text: string;
  context: ChatContext | null;
  /** What was sent with a question. */
  files: ChatFile[];
  steps: ChatStep[];
  changes: ChatChange[];
  thought: ChatThought | null;
  state: "working" | "waiting" | "done" | "failed";
  model: string | null;
  created_at: string;
}

/** What the page hears while an answer is written (server-sent events). */
export type ChatEvent =
  | { type: "start"; chat: { id: string; title: string }; question: ChatMessage | null; answer: ChatMessage }
  | { type: "text"; text: string }
  /** More of what it's thinking (text), or how much longer it thought (ms), as it goes. */
  | { type: "thinking"; text: string; ms: number }
  | { type: "step"; step: ChatStep }
  | { type: "done"; answer: ChatMessage }
  | { type: "error"; message: string };

/** Longest the notes an owner or admin writes for Tavo may be (Settings → AI assistants): they go with every question. */
export const TAVO_NOTES_CHARS = 1500;

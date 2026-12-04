/**
 * Crewtavo's AI chat (the API's routes/assistant.ts). Chats and their messages are read straight
 * from the database (each person sees only their own); an answer streams from the API as it's
 * written, into the same cache the thread reads, so a page or panel that opens mid-answer shows it.
 */
import type { AiLimit } from "@crewtavo/core/assistants";
import { CHAT_FILE_BYTES, CHAT_LEVELS, CHAT_THINKING, chatFileKind, DEFAULT_CHAT_ACCESS, type ChatAccess, type ChatContext, type ChatEvent, type ChatFile, type ChatMessage, type ChatModel, type ChatThinking } from "@crewtavo/core/assistantChat";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { activeCompany, api, ApiError, refreshSignIn, supabase, unwrap } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { signedUrls, storedType, uploadFile } from "@/lib/files";
import { useSession } from "@/lib/session";
import { readEvents } from "../chat/data";

export interface AssistantArea {
  key: ChatAccess["areas"][number];
  label: string;
  group: string;
  money?: boolean;
}

export interface AssistantOptions {
  on: boolean;
  off_reason: string | null;
  read_only: boolean;
  /** How far the person's role may take it, set by an owner or admin. */
  limit: AiLimit;
  /** The models in the menu itself. With OpenRouter or Ollama installed that's a few of theirs. */
  models: ChatModel[];
  model: string | null;
  /** How many models OpenRouter and Ollama offer in all (useRouterModels), a search away; 0 when the menu has them all. */
  more_models?: number;
  areas: AssistantArea[];
  name: string | null;
}

export interface ChatRow {
  id: string;
  title: string;
  pinned: boolean;
  updated_at: string;
}

export const assistantKeys = {
  all: (company: string) => ["assistant", company] as const,
  options: (company: string) => ["assistant", company, "options"] as const,
  chats: (company: string) => ["assistant", company, "chats"] as const,
  messages: (company: string, chatId: string) => ["assistant", company, "messages", chatId] as const,
};

export function useAssistantOptions(enabled = true) {
  const { company } = useSession();
  return useQuery({ queryKey: assistantKeys.options(company.id), queryFn: () => api.get<AssistantOptions>("/assistant/options"), enabled, staleTime: 5 * 60_000 });
}

/** Every model of Ollama's and OpenRouter's this person may pick, OpenRouter's most used first: read when the picker opens, hundreds of them. */
export function useRouterModels(enabled: boolean) {
  const { company } = useSession();
  return useQuery({ queryKey: [...assistantKeys.all(company.id), "models"], queryFn: async () => (await api.get<{ models: ChatModel[] }>("/assistant/models")).models, enabled, staleTime: 30 * 60_000 });
}

/** Every model the company's AI apps offer, whatever is chosen for the team: what an owner or admin picks from (TeamAiModels). */
export function useAllModels(enabled: boolean) {
  const { company } = useSession();
  return useQuery({ queryKey: [...assistantKeys.all(company.id), "models", "all"], queryFn: async () => (await api.get<{ models: ChatModel[] }>("/assistant/models/all")).models, enabled, staleTime: 60_000 });
}

/**
 * Whether there's an Assistant for this person to use: the business added Claude, ChatGPT, OpenRouter or Ollama in Apps
 * (or the server has an AI of its own), and AI is on for them. The sidebar's link, search and the
 * top bar's button go by it. Remembered on this device, so the link is there with the rest of the
 * sidebar rather than a moment after it.
 */
export function useAssistantOffered(enabled = true): boolean {
  const { company } = useSession();
  const options = useAssistantOptions(enabled);
  const key = `crewtavo.assistant.offered.${company.id}`;
  const offered = options.data ? !options.data.off_reason : null;
  useEffect(() => {
    if (offered === null) return;
    try {
      localStorage.setItem(key, offered ? "1" : "0");
    } catch {
      // Private browsing: asked again on the next visit.
    }
  }, [key, offered]);
  if (!enabled) return false;
  if (offered !== null) return offered;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function useChats() {
  const { company } = useSession();
  return useQuery({
    queryKey: assistantKeys.chats(company.id),
    queryFn: async () =>
      unwrap(
        await supabase()
          .from("assistant_chats")
          .select("id, title, pinned, updated_at")
          .eq("company_id", company.id)
          .order("pinned", { ascending: false })
          .order("updated_at", { ascending: false })
          .limit(300),
      ) as ChatRow[],
  });
}

/** A chat's messages oldest first. Left alone while an answer streams into them (see `ask`). */
export function useMessages(chatId: string | null) {
  const { company } = useSession();
  return useQuery({
    queryKey: assistantKeys.messages(company.id, chatId ?? ""),
    enabled: Boolean(chatId),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    // An answer still being written that isn't streaming into this tab (the page was reloaded, another tab asked, or the
    // connection dropped while the server carried on) is read again until it's done, for as long as one takes.
    refetchInterval: (query) => (chatId && !answering.has(chatId) && query.state.data?.some((m) => m.state === "working" && Date.now() - Date.parse(m.created_at) < 15 * 60_000) ? 3000 : false),
    queryFn: async () =>
      unwrap(
        await supabase()
          .from("assistant_messages")
          .select("id, role, reply_to, current, text, context, files, steps, changes, thought, state, model, created_at")
          .eq("chat_id", chatId!)
          .order("created_at")
          .order("id"),
      ) as unknown as ChatMessage[],
  });
}

/** Where the docked panel remembers its chat, for this visit, this business and this person. */
export const panelChatKey = (company: string, user: string) => `crewtavo.assistant.panel.${company}.${user}`;

// Chats being answered in this tab: the composer waits, and the answer shows it's still writing.
const answering = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function useAnswering(chatId: string | null) {
  return useSyncExternalStore(subscribe, () => (chatId ? answering.has(chatId) : false));
}

// What went wrong with an answer, said while it streamed (it isn't saved: a reload shows it stopped).
const failures = new Map<string, string>();

export function useFailure(answerId: string) {
  return useSyncExternalStore(subscribe, () => failures.get(answerId) ?? null);
}

/** What the person last picked, kept on this device for every chat. */
export interface ChatPrefs {
  model: string | null;
  thinking: ChatThinking;
  access: ChatAccess;
  /** The OpenRouter and Ollama models this person picked from the full list, newest first: they join the menu's few. */
  recent: ChatModel[];
}
const RECENT_MODELS = 5;
/** `picked` at the front of the recent ones. */
export const withRecent = (recent: ChatModel[], picked: ChatModel) => [picked, ...recent.filter((m) => m.id !== picked.id)].slice(0, RECENT_MODELS);

// Each person's own, on a device several share: one person's Full access is never the next one's starting point.
const prefsKey = (user: string) => `crewtavo.assistant.${user}`;

function storedPrefs(user: string): ChatPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(prefsKey(user)) ?? "{}") as Partial<ChatPrefs>;
    return {
      model: typeof saved.model === "string" ? saved.model : null,
      thinking: CHAT_THINKING.includes(saved.thinking!) ? saved.thinking! : "standard",
      access: saved.access && CHAT_LEVELS.includes(saved.access.level) ? { level: saved.access.level, areas: Array.isArray(saved.access.areas) ? saved.access.areas : [] } : DEFAULT_CHAT_ACCESS,
      recent: (Array.isArray(saved.recent) ? saved.recent : []).filter((m) => m && typeof m.id === "string" && typeof m.name === "string" && (m.service === "openrouter" || m.service === "ollama")).slice(0, RECENT_MODELS),
    };
  } catch {
    return { model: null, thinking: "standard", access: DEFAULT_CHAT_ACCESS, recent: [] };
  }
}

export function useChatPrefs() {
  const { userId } = useSession();
  const [prefs, setPrefs] = useState(() => storedPrefs(userId));
  const update = useCallback((change: Partial<ChatPrefs>) => {
    setPrefs((was) => {
      const next = { ...was, ...change };
      try {
        localStorage.setItem(prefsKey(userId), JSON.stringify(next));
      } catch {
        // Private browsing: kept for this visit only.
      }
      return next;
    });
  }, [userId]);
  return [prefs, update] as const;
}

/** The model to ask with: the one picked, while it's still offered (in the menu, or one of OpenRouter's the person picked while OpenRouter is installed), or the company's. */
export const modelFor = (prefs: ChatPrefs, options: AssistantOptions | undefined) =>
  options?.models.find((m) => m.id === prefs.model) ??
  (options?.more_models ? prefs.recent.find((m) => m.id === prefs.model) : undefined) ??
  options?.models.find((m) => m.id === options.model) ??
  options?.models[0] ??
  null;

// Photos attached in this tab, by where they're stored: shown from the device, with no wait for a link.
const previews = new Map<string, string>();

/**
 * Stores a photo or file to send with a question, in the person's own chat folder (which only they
 * read). A photo is shrunk first. One that's never sent is cleared away overnight (the API's tidyAiChatFiles).
 */
export async function attach(company: string, user: string, file: File, preview?: string): Promise<ChatFile> {
  const kind = chatFileKind(file);
  if (kind !== "photo" && file.size > CHAT_FILE_BYTES) throw new Error(`${file.name} is larger than ${CHAT_FILE_BYTES / 1024 / 1024} MB.`);
  const path = await uploadFile(company, `ai-chat/${user}`, file);
  if (preview) previews.set(path, preview);
  return { path, name: file.name, type: kind === "photo" ? storedType(path, file) : file.type, size: file.size };
}

/** Takes back one that was attached and not sent. */
export const unattach = (file: ChatFile) => void supabase().storage.from("files").remove([file.path]);

/** Where to load each of a question's photos and files from: this device's own copy of a photo just attached, else a link good for an hour. */
export function useFileLinks(files: ChatFile[]): Record<string, string> {
  const wanted = files.map((f) => f.path).filter((path) => !previews.has(path));
  const { data } = useQuery({ queryKey: ["assistant-files", ...wanted], queryFn: () => signedUrls(wanted), enabled: wanted.length > 0, staleTime: 50 * 60_000 });
  return Object.fromEntries(files.flatMap((f) => { const url = previews.get(f.path) ?? data?.[f.path]; return url ? [[f.path, url]] : []; }));
}

/** "$3 in · $15 out", "Free", or that OpenRouter picks: a model's price per million tokens. */
export function modelPrice(model: Pick<ChatModel, "price">): string {
  if (model.price === undefined) return "";
  if (model.price === null) return "Price varies";
  if (!model.price.in && !model.price.out) return "Free";
  // Money to the cent ("$0.30", "$2.50"), whole dollars bare ("$3"), and a third place only where cents can't say it ("$0.075").
  const amount = (n: number) => (n >= 100 || Number.isInteger(n) ? String(Math.round(n)) : Number.isInteger(Math.round(n * 1000) / 10) ? n.toFixed(2) : n.toFixed(3));
  const usd = (n: number) => "$" + amount(n);
  return `${usd(model.price.in)} in · ${usd(model.price.out)} out`;
}

/** "1M", "200K": how much conversation a model takes, in tokens. */
export const modelContext = (tokens: number | undefined) => (!tokens ? "" : tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}K`);

/** The server sends something every quarter minute while it answers (routes/assistant.ts); this long with nothing is a connection that died without saying so. */
const QUIET_MS = 50_000;
const DROPPED = "The connection dropped. If it was still answering, the answer shows here when it's done.";

/** POSTs to the API and hands each server-sent event to `handle` until the answer is done. */
async function streamFrom(path: string, body: unknown, handle: (event: ChatEvent) => void) {
  const gone = new AbortController();
  const post = async () => {
    const { data } = await supabase().auth.getSession();
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
    if (data.session) headers.Authorization = `Bearer ${data.session.access_token}`;
    const company = activeCompany();
    if (company) headers["X-Company-Id"] = company;
    return fetch(`/api${path}`, { method: "POST", headers, body: JSON.stringify(body), cache: "no-store", signal: gone.signal });
  };
  let res = await post().catch(() => null);
  if (res?.status === 401 && (await refreshSignIn()) === "ok") res = await post().catch(() => null);
  if (!res) throw new ApiError("You're offline. Check your connection and try again.", 0, "network");
  if (!res.ok || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(json.error ?? "Something went wrong. Try again.", res.status);
  }
  // Every chunk, the server's quiet "still here" included, puts the timer off.
  let quiet = setTimeout(() => gone.abort(), QUIET_MS);
  const heard = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      clearTimeout(quiet);
      quiet = setTimeout(() => gone.abort(), QUIET_MS);
      controller.enqueue(chunk);
    },
  });
  try {
    await readEvents(res.body.pipeThrough(heard), (event) => handle(event as unknown as ChatEvent));
  } catch (error) {
    if (gone.signal.aborted) throw new ApiError(DROPPED, 0, "network");
    throw error;
  } finally {
    clearTimeout(quiet);
  }
}

type Patch = (rows: ChatMessage[]) => ChatMessage[];

/**
 * Asks, asks again or answers a change's OK, writing what streams back into the chat's messages.
 * Calls `onChat` once the chat exists (a new one is made by the first question) and resolves when
 * the answer is done. A problem shows on the answer (useFailure), or, when it stopped before there
 * was one (the company turned the assistant off, say), goes to `onError`.
 */
export async function ask(
  queryClient: QueryClient,
  company: string,
  path: string,
  body: unknown,
  { chatId, onChat, onError, onGone }: { chatId: string | null; onChat?: (id: string) => void; onError: (message: string) => void; /** The chat isn't there anymore (deleted elsewhere). */ onGone?: () => void },
) {
  let id = chatId;
  let answerId: string | null = null;
  const patch = (change: Patch) => id && queryClient.setQueryData<ChatMessage[]>(assistantKeys.messages(company, id), (rows) => change(rows ?? []));
  const patchAnswer = (change: (answer: ChatMessage) => ChatMessage) => patch((rows) => rows.map((r) => (r.id === answerId ? change(r) : r)));
  const failed = (message: string) => {
    if (!answerId) return onError(message);
    failures.set(answerId, message);
    changed();
  };
  if (id) {
    answering.add(id);
    changed();
  }
  try {
    await streamFrom(path, body, (event) => {
      switch (event.type) {
        case "start": {
          if (!id) {
            id = event.chat.id;
            answering.add(id);
            changed();
          }
          answerId = event.answer.id;
          failures.delete(answerId);
          const answer = event.answer;
          patch((rows) => {
            let next = event.question ? [...rows, event.question] : rows;
            // Asked again: the earlier tries of this answer step aside.
            next = next.map((r) => (r.reply_to === answer.reply_to && r.id !== answer.id ? { ...r, current: false } : r));
            return next.some((r) => r.id === answer.id) ? next.map((r) => (r.id === answer.id ? answer : r)) : [...next, answer];
          });
          if (!chatId) onChat?.(id);
          void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(company) });
          return;
        }
        case "text":
          patchAnswer((a) => ({ ...a, text: a.text + event.text }));
          return;
        case "step":
          patchAnswer((a) => ({ ...a, steps: [...a.steps, event.step] }));
          return;
        case "thinking":
          patchAnswer((a) => ({ ...a, thought: { text: (a.thought?.text ?? "") + event.text, ms: (a.thought?.ms ?? 0) + event.ms } }));
          return;
        case "done":
          patchAnswer(() => event.answer);
          return;
        case "error":
          failed(errorMessage({ message: event.message }));
          return;
      }
    });
  } catch (error) {
    failed(errorMessage(error));
    if (error instanceof ApiError && error.status === 404) onGone?.();
  } finally {
    if (id) {
      answering.delete(id);
      changed();
      void queryClient.invalidateQueries({ queryKey: assistantKeys.messages(company, id) });
    }
    void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(company) });
  }
}

export function useChatActions() {
  const queryClient = useQueryClient();
  const { company, userId } = useSession();
  const chats = assistantKeys.chats(company.id);
  return {
    rename: async (id: string, title: string) => {
      unwrap(await supabase().from("assistant_chats").update({ title }).eq("id", id).select("id"));
      await queryClient.invalidateQueries({ queryKey: chats });
    },
    pin: async (id: string, pinned: boolean) => {
      unwrap(await supabase().from("assistant_chats").update({ pinned }).eq("id", id).select("id"));
      await queryClient.invalidateQueries({ queryKey: chats });
    },
    remove: async (id: string) => {
      unwrap(await supabase().from("assistant_chats").delete().eq("id", id).select("id"));
      queryClient.removeQueries({ queryKey: assistantKeys.messages(company.id, id) });
      if (sessionStorage.getItem(panelChatKey(company.id, userId)) === id) sessionStorage.removeItem(panelChatKey(company.id, userId));
      await queryClient.invalidateQueries({ queryKey: chats });
    },
    /** Stops the answer being written: what it has said and done stays, and nothing more runs. */
    stop: async (chatId: string) => {
      await api.post(`/assistant/chats/${chatId}/stop`);
    },
    /** Carry on from another try of the last answer. */
    show: async (chatId: string, answer: ChatMessage) => {
      await api.post(`/assistant/answers/${answer.id}/show`);
      queryClient.setQueryData<ChatMessage[]>(assistantKeys.messages(company.id, chatId), (rows) =>
        rows?.map((r) => (r.reply_to === answer.reply_to ? { ...r, current: r.id === answer.id } : r)),
      );
    },
  };
}

/** The record open on screen, from its address, for the side panel to ask about. */
const RECORD = /^\/(jobs|clients|quotes|invoices|requests)\/([0-9a-f-]{36})(?:\/|$)/;
const KINDS = { jobs: "job", clients: "client", quotes: "quote", invoices: "invoice", requests: "request" } as const;

export function useRecordContext(pathname: string): ChatContext | null {
  const match = RECORD.exec(pathname);
  const kind = match ? KINDS[match[1] as keyof typeof KINDS] : null;
  const id = match?.[2] ?? null;
  const { company } = useSession();
  const { data } = useQuery({
    queryKey: ["assistant", company.id, "record", kind, id],
    enabled: Boolean(kind && id),
    staleTime: 60_000,
    queryFn: async (): Promise<string> => {
      const db = supabase();
      switch (kind) {
        case "job": {
          const row = unwrap(await db.from("jobs").select("number, title").eq("id", id!).single());
          return `Job #${row.number}${row.title ? ` · ${row.title}` : ""}`;
        }
        case "client":
          return unwrap(await db.from("clients").select("display_name").eq("id", id!).single()).display_name ?? "This client";
        case "quote": {
          const row = unwrap(await db.from("quotes").select("number, title").eq("id", id!).single());
          return `Quote #${row.number}${row.title ? ` · ${row.title}` : ""}`;
        }
        case "invoice": {
          const row = unwrap(await db.from("invoices").select("number, subject").eq("id", id!).single());
          return `Invoice #${row.number}${row.subject ? ` · ${row.subject}` : ""}`;
        }
        default: {
          const row = unwrap(await db.from("requests").select("number, title").eq("id", id!).single());
          return `Request #${row.number}${row.title ? ` · ${row.title}` : ""}`;
        }
      }
    },
  });
  if (!kind || !id) return null;
  return { kind, id, label: (data ?? `This ${kind}`).slice(0, 120) };
}

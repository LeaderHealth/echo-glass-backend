/**
 * Crewtavo's AI chat (the API's routes/assistant.ts). Chats and their messages are read straight
 * from the database (each person sees only their own); an answer streams from the API as it's
 * written, into the same cache the thread reads, so a page or panel that opens mid-answer shows it.
 */
import type { AiLimit } from "@crewtavo/core/assistants";
import { CHAT_LEVELS, CHAT_THINKING, DEFAULT_CHAT_ACCESS, type ChatAccess, type ChatContext, type ChatEvent, type ChatMessage, type ChatModel, type ChatThinking } from "@crewtavo/core/assistantChat";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore } from "react";
import { activeCompany, api, ApiError, refreshSignIn, supabase, unwrap } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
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
  models: ChatModel[];
  model: string | null;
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
    // An answer still being written that isn't streaming into this tab (the page was reloaded, or the
    // connection dropped while the server carried on) is read again until it's done.
    refetchInterval: (query) => (chatId && !answering.has(chatId) && query.state.data?.some((m) => m.state === "working") ? 3000 : false),
    queryFn: async () =>
      unwrap(
        await supabase()
          .from("assistant_messages")
          .select("id, role, reply_to, current, text, context, steps, changes, thought, state, model, created_at")
          .eq("chat_id", chatId!)
          .order("created_at")
          .order("id"),
      ) as unknown as ChatMessage[],
  });
}

/** Where the docked panel remembers its chat, for this visit and this business. */
export const panelChatKey = (company: string) => `crewtavo.assistant.panel.${company}`;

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
}

const PREFS_KEY = "crewtavo.assistant";

function storedPrefs(): ChatPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Partial<ChatPrefs>;
    return {
      model: typeof saved.model === "string" ? saved.model : null,
      thinking: CHAT_THINKING.includes(saved.thinking!) ? saved.thinking! : "standard",
      access: saved.access && CHAT_LEVELS.includes(saved.access.level) ? { level: saved.access.level, areas: Array.isArray(saved.access.areas) ? saved.access.areas : [] } : DEFAULT_CHAT_ACCESS,
    };
  } catch {
    return { model: null, thinking: "standard", access: DEFAULT_CHAT_ACCESS };
  }
}

export function useChatPrefs() {
  const [prefs, setPrefs] = useState(storedPrefs);
  const update = useCallback((change: Partial<ChatPrefs>) => {
    setPrefs((was) => {
      const next = { ...was, ...change };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // Private browsing: kept for this visit only.
      }
      return next;
    });
  }, []);
  return [prefs, update] as const;
}

/** The model to ask with: the one picked, while it's still offered, or the company's. */
export const modelFor = (prefs: ChatPrefs, options: AssistantOptions | undefined) =>
  options?.models.find((m) => m.id === prefs.model) ?? options?.models.find((m) => m.id === options.model) ?? options?.models[0] ?? null;

/** POSTs to the API and hands each server-sent event to `handle` until the answer is done. */
async function streamFrom(path: string, body: unknown, handle: (event: ChatEvent) => void) {
  const post = async () => {
    const { data } = await supabase().auth.getSession();
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
    if (data.session) headers.Authorization = `Bearer ${data.session.access_token}`;
    const company = activeCompany();
    if (company) headers["X-Company-Id"] = company;
    return fetch(`/api${path}`, { method: "POST", headers, body: JSON.stringify(body), cache: "no-store" });
  };
  let res = await post().catch(() => null);
  if (res?.status === 401 && (await refreshSignIn()) === "ok") res = await post().catch(() => null);
  if (!res) throw new ApiError("You're offline. Check your connection and try again.", 0, "network");
  if (!res.ok || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(json.error ?? "Something went wrong. Try again.", res.status);
  }
  await readEvents(res.body, (event) => handle(event as unknown as ChatEvent));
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
  { chatId, onChat, onError }: { chatId: string | null; onChat?: (id: string) => void; onError: (message: string) => void },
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
  const { company } = useSession();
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
      if (sessionStorage.getItem(panelChatKey(company.id)) === id) sessionStorage.removeItem(panelChatKey(company.id));
      await queryClient.invalidateQueries({ queryKey: chats });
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

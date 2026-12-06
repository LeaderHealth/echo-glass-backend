/**
 * One chat with Tavo, Crewtavo's AI, on its page or docked beside a record: the thread, kept scrolled to
 * the newest words while they come in, and the composer under it. Before the first question it
 * shows `hello` instead, which places the composer itself.
 */
import type { ChatContext, ChatFile, ChatMessage } from "@crewtavo/core/assistantChat";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { confirm } from "@/components/ui/Confirm";
import { toast } from "@/lib/toast";
import { hasRole, useSession } from "@/lib/session";
import { Composer } from "./Composer";
import { ask, modelFor, useAnswering, useChatActions, useChatPrefs, useMessages, type AssistantOptions } from "./data";
import { Asking, Thread, type ThreadActions } from "./Thread";
import styles from "./assistant.module.css";

export function Conversation({
  chatId,
  onChat,
  onGone,
  options,
  context,
  onDropContext,
  variant = "page",
  hello,
}: {
  chatId: string | null;
  onChat: (id: string) => void;
  /** The chat was deleted somewhere else: what a question to it finds. */
  onGone?: () => void;
  options: AssistantOptions;
  context?: ChatContext | null;
  onDropContext?: () => void;
  variant?: "page" | "panel";
  hello: (composer: ReactNode, send: (text: string) => void) => ReactNode;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const { company } = session;
  const admin = hasRole(session, "admin");
  const [prefs, setPrefs] = useChatPrefs();
  const model = modelFor(prefs, options);
  const { data: messages = [], isLoading, isSuccess } = useMessages(chatId);
  const answering = useAnswering(chatId);
  const actions = useChatActions();
  // The first question of a new chat, shown until the chat it starts exists.
  const [asking, setAsking] = useState<{ text: string; files: ChatFile[] } | null>(null);
  // A first question turned away, for the composer that comes back with the empty chat: the one it was typed in is gone.
  const [givenBack, setGivenBack] = useState<{ text: string; files: ChatFile[] }>({ text: "", files: [] });
  const busy = answering || asking !== null;
  // Still on screen: a chat that starts after the person left for another screen doesn't pull them back.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);

  // Read, and nothing in it: deleted somewhere else, or never this person's.
  const gone = Boolean(chatId) && isSuccess && !messages.length && !busy;
  useEffect(() => {
    if (gone) onGone?.();
  }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it's found gone

  // The names to say under answers: the menu's models, and OpenRouter's that this person picked from the full list.
  // Under each answer, a company's name for a model; owners and admins see the model behind it too.
  const named = useMemo(() => [...options.models.map((m) => (admin && m.target ? { ...m, name: `${m.name} · ${m.target.name}` } : m)), ...prefs.recent], [options.models, prefs.recent, admin]);
  const settings = () => ({ model: model!.id, thinking: prefs.thinking, access: prefs.access });
  /** Resolves false when it was turned away before an answer started, so the composer gives the words back. */
  const send = async (text: string, files: ChatFile[] = []) => {
    if (!model || busy) return false;
    if (!chatId) {
      slideFrom.current = box.current?.getBoundingClientRect().top ?? null;
      setAsking({ text, files });
    }
    let turnedAway = false;
    await ask(queryClient, company.id, "/assistant/ask", { chat_id: chatId ?? undefined, text, files, context: context ?? null, ...settings() }, {
      chatId,
      onChat: (id) => {
        if (!here.current) return;
        setAsking(null);
        onChat(id);
      },
      onError: (message) => {
        turnedAway = true;
        if (!chatId) setGivenBack({ text, files });
        toast.error(message);
      },
      onGone,
    });
    setAsking(null);
    return !turnedAway;
  };

  const threadActions: ThreadActions = {
    retry: async (answer) => {
      if (!model) return;
      // An earlier try's changes stand. It's told so, but the person should know before it has another go.
      const made = messages.filter((m) => m.reply_to === answer.reply_to).flatMap((m) => m.steps.filter((s) => s.changed && s.ok));
      if (made.length) {
        const ok = await confirm({
          title: "Ask again?",
          body: `It already made ${made.length === 1 ? "a change" : `${made.length} changes`} for this answer (${[...new Set(made.map((s) => s.label))].slice(0, 4).join(", ")}). ${made.length === 1 ? "It stays" : "They stay"} as made. It's told not to repeat ${made.length === 1 ? "it" : "them"}, but check what it does.`,
          confirmLabel: "Ask again",
        });
        if (!ok) return;
      }
      void ask(queryClient, company.id, `/assistant/answers/${answer.id}/retry`, settings(), { chatId, onError: (m) => toast.error(m) });
    },
    decide: (answer, approve) => model && void ask(queryClient, company.id, `/assistant/answers/${answer.id}/decide`, { approve, ...settings() }, { chatId, onError: (m) => toast.error(m) }),
    show: (answer: ChatMessage) => chatId && actions.show(chatId, answer).catch((e: Error) => toast.error(e.message)),
  };

  // Kept at the newest words while they come in, unless the person scrolled up to read.
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [messages, asking]);
  // The first question: the box glides from the greeting down to its place under the thread.
  const box = useRef<HTMLDivElement>(null);
  const slideFrom = useRef<number | null>(null);
  const greeting = !chatId && asking === null;
  useLayoutEffect(() => {
    const from = slideFrom.current;
    slideFrom.current = null;
    const el = box.current;
    if (greeting || from === null || !el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const by = from - el.getBoundingClientRect().top;
    if (Math.abs(by) > 4) el.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 380, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    scroller.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, delay: 120, easing: "ease-out", fill: "backwards" });
  }, [greeting]);
  const onScroll = () => {
    const el = scroller.current!;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const composer = (
    <div ref={box}>
      <Composer
        options={options}
        prefs={prefs}
        setPrefs={setPrefs}
        model={model}
        busy={busy}
        onSend={send}
        onStop={answering && chatId ? () => void actions.stop(chatId).catch((e: Error) => toast.error(e.message)) : undefined}
        draft={givenBack.text}
        draftFiles={givenBack.files}
        context={context}
        onDropContext={onDropContext}
        placeholder={chatId ? "Reply to Tavo" : "Ask Tavo"}
        autoFocus={variant === "page" && window.matchMedia("(pointer: fine)").matches}
      />
    </div>
  );

  if (greeting) return <>{hello(composer, send)}</>;
  return (
    <div className={styles.conversationBody} data-variant={variant}>
      <div className={styles.scroller} ref={scroller} onScroll={onScroll}>
        <div className={styles.thread}>
          {asking !== null ? <Asking text={asking.text} files={asking.files} /> : isLoading ? null : <Thread messages={messages} models={named} busy={busy} actions={threadActions} />}
        </div>
      </div>
      {/* For a screen reader: that it's answering, and when the answer is there or wants an OK. The words themselves are read from the thread. */}
      <p className="sr-only" role="status">
        {busy ? "Tavo is answering." : messages.at(-1)?.state === "waiting" ? "Tavo needs your OK to make a change." : messages.at(-1)?.state === "failed" ? "The answer stopped before it finished." : messages.length ? "Tavo answered." : ""}
      </p>
      <div className={styles.dock}>
        {composer}
        {variant === "page" && <p className={styles.fine}>Tavo is an AI and can make mistakes. It sees only what your role can.</p>}
      </div>
    </div>
  );
}

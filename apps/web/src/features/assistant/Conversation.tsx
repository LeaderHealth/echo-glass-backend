/**
 * One chat with Crewtavo's AI, on its page or docked beside a record: the thread, kept scrolled to
 * the newest words while they come in, and the composer under it. Before the first question it
 * shows `hello` instead, which places the composer itself.
 */
import type { ChatContext, ChatMessage } from "@crewtavo/core/assistantChat";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "@/lib/toast";
import { useSession } from "@/lib/session";
import { Composer } from "./Composer";
import { ask, modelFor, useAnswering, useChatActions, useChatPrefs, useMessages, type AssistantOptions } from "./data";
import { Asking, Thread, type ThreadActions } from "./Thread";
import styles from "./assistant.module.css";

export function Conversation({
  chatId,
  onChat,
  options,
  context,
  onDropContext,
  variant = "page",
  hello,
}: {
  chatId: string | null;
  onChat: (id: string) => void;
  options: AssistantOptions;
  context?: ChatContext | null;
  onDropContext?: () => void;
  variant?: "page" | "panel";
  hello: (composer: ReactNode, send: (text: string) => void) => ReactNode;
}) {
  const queryClient = useQueryClient();
  const { company } = useSession();
  const [prefs, setPrefs] = useChatPrefs();
  const model = modelFor(prefs, options);
  const { data: messages = [], isLoading } = useMessages(chatId);
  const answering = useAnswering(chatId);
  const actions = useChatActions();
  // The first question of a new chat, shown until the chat it starts exists.
  const [asking, setAsking] = useState<string | null>(null);
  // A first question turned away, for the composer that comes back with the empty chat: the one it was typed in is gone.
  const [givenBack, setGivenBack] = useState("");
  const busy = answering || asking !== null;
  // Still on screen: a chat that starts after the person left for another screen doesn't pull them back.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);

  const settings = () => ({ model: model!.id, thinking: prefs.thinking, access: prefs.access });
  /** Resolves false when it was turned away before an answer started, so the composer gives the words back. */
  const send = async (text: string) => {
    if (!model || busy) return false;
    if (!chatId) setAsking(text);
    let turnedAway = false;
    await ask(queryClient, company.id, "/assistant/ask", { chat_id: chatId ?? undefined, text, context: context ?? null, ...settings() }, {
      chatId,
      onChat: (id) => {
        if (!here.current) return;
        setAsking(null);
        onChat(id);
      },
      onError: (message) => {
        turnedAway = true;
        if (!chatId) setGivenBack(text);
        toast.error(message);
      },
    });
    setAsking(null);
    return !turnedAway;
  };

  const threadActions: ThreadActions = {
    retry: (answer) => model && void ask(queryClient, company.id, `/assistant/answers/${answer.id}/retry`, settings(), { chatId, onError: (m) => toast.error(m) }),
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
  const onScroll = () => {
    const el = scroller.current!;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const composer = (
    <Composer
      options={options}
      prefs={prefs}
      setPrefs={setPrefs}
      model={model}
      busy={busy}
      onSend={send}
      draft={givenBack}
      context={context}
      onDropContext={onDropContext}
      placeholder={chatId ? "Reply to Crewtavo" : "Ask Crewtavo"}
      autoFocus={variant === "page" && window.matchMedia("(pointer: fine)").matches}
    />
  );

  if (!chatId && asking === null) return <>{hello(composer, send)}</>;
  return (
    <div className={styles.conversationBody} data-variant={variant}>
      <div className={styles.scroller} ref={scroller} onScroll={onScroll}>
        <div className={styles.thread}>
          {asking !== null ? <Asking text={asking} /> : isLoading ? null : <Thread messages={messages} models={options.models} busy={busy} actions={threadActions} />}
        </div>
      </div>
      <div className={styles.dock}>
        {composer}
        {variant === "page" && <p className={styles.fine}>Crewtavo's AI can make mistakes. It sees only what your role can.</p>}
      </div>
    </div>
  );
}

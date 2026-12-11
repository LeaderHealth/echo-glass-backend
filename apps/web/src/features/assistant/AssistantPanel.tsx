/**
 * The assistant docked beside whatever's open (as Gemini sits beside a doc): opened from the top
 * bar's sparkle, it asks about the job, client, quote, invoice or request on screen, and its chat
 * carries on as the person moves around. On a phone it covers the screen.
 */
import type { ChatContext } from "@crewtavo/core/assistantChat";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { BrandMark } from "@/components/shell/BrandMark";
import { Icon } from "@/components/ui/Icon";
import { useKeyboardFit } from "@/lib/keyboardFit";
import { Off } from "./AssistantPage";
import { Conversation } from "./Conversation";
import { CONTEXT_ICONS } from "./Composer";
import { useSession } from "@/lib/session";
import { panelChatKey, useAssistantOptions, useRecordContext } from "./data";
import styles from "./assistant.module.css";

const ASKS: Record<ChatContext["kind"], string[]> = {
  job: ["What's left before I can invoice this?", "Sum up this job", "What's on its next visit?"],
  client: ["Sum up this client", "What do they owe?", "What work have we done for them?"],
  quote: ["Sum up this quote", "How could this quote win?", "Has the client looked at it?"],
  invoice: ["Sum up this invoice", "Is this paid?", "Draft a friendly payment reminder"],
  request: ["Sum up this request", "What should we quote for this?", "Who could go assess it?"],
};

export function AssistantPanel({ onClose }: { onClose: () => void }) {
  const { pathname } = useLocation();
  const options = useAssistantOptions();
  const record = useRecordContext(pathname);
  const session = useSession();
  const CHAT_KEY = panelChatKey(session.company.id, session.userId);
  const [chatId, setChatId] = useState<string | null>(() => sessionStorage.getItem(CHAT_KEY));
  // Taken off a question with the chip's ×, until another record opens.
  const [dropped, setDropped] = useState<string | null>(null);
  const context = record && dropped !== record.id ? record : null;
  const panel = useRef<HTMLElement>(null);
  useKeyboardFit(panel);

  useEffect(() => {
    if (chatId) sessionStorage.setItem(CHAT_KEY, chatId);
    else sessionStorage.removeItem(CHAT_KEY);
  }, [chatId, CHAT_KEY]);

  // Opened, it takes the keyboard: the box on a desktop, the panel itself on a phone (so its keyboard doesn't jump up unasked).
  // Closed, the keyboard goes back to where it was, the sparkle in the top bar as a rule.
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    const el = panel.current;
    ((window.matchMedia("(pointer: fine)").matches && el?.querySelector("textarea")) || el)?.focus();
    return () => {
      if (from?.isConnected && (!document.activeElement || document.activeElement === document.body)) from.focus();
    };
  }, []);

  useEffect(() => {
    // Not while a dialog or a menu is open over it (a toast or banner, popover="manual", doesn't count): Escape is theirs.
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && !document.querySelector('dialog[open], [popover="auto"]:popover-open') && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside ref={panel} className={styles.panel} aria-label="Echo Assistant" tabIndex={-1}>
      <header className={styles.panelHead}>
        <BrandMark size={18} />
        <h2>Echo Assistant</h2>
        {chatId && (
          <button type="button" className={styles.iconButton} onClick={() => setChatId(null)} aria-label="New chat" title="New chat">
            <Icon name="compose" size={18} />
          </button>
        )}
        <Link to={chatId ? `/assistant/${chatId}` : "/assistant"} className={styles.iconButton} onClick={onClose} aria-label="Open the full page" title="Open the full page">
          <Icon name="maximize" size={16} />
        </Link>
        <button type="button" className={styles.iconButton} onClick={onClose} aria-label="Close Echo Assistant" title="Close">
          <Icon name="x" size={18} />
        </button>
      </header>
      {options.data ? (
        options.data.off_reason ? (
          <Off options={options.data} />
        ) : (
          <Conversation
            key={chatId ?? "new"}
            variant="panel"
            chatId={chatId}
            options={options.data}
            onChat={setChatId}
            onGone={() => setChatId(null)}
            context={context}
            onDropContext={record ? () => setDropped(record.id) : undefined}
            hello={(composer, send) => <PanelHello context={context} composer={composer} send={send} />}
          />
        )
      ) : null}
    </aside>
  );
}

function PanelHello({ context, composer, send }: { context: ChatContext | null; composer: ReactNode; send: (text: string) => void }) {
  return (
    <div className={styles.panelHello}>
      <div className={styles.panelHelloBody}>
        {context ? (
          <p className={styles.seen}>
            <Icon name={CONTEXT_ICONS[context.kind]} size={14} />
            <span>Asks about {context.label}</span>
          </p>
        ) : (
          <p className={styles.seen}>Ask about anything in Echo Glass. Open a job, client or quote to ask about it.</p>
        )}
        {context && (
          <div className={styles.chips}>
            {ASKS[context.kind].map((text) => (
              <button key={text} type="button" className={styles.chip} onClick={() => send(text)}>
                {text}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className={styles.dock}>{composer}</div>
    </div>
  );
}

/**
 * Assistant: chatting with Tavo, Crewtavo's AI. Earlier chats down the left (pinned first, then by when),
 * the conversation beside them. A new chat greets the person with the composer in the middle and a
 * few things to try (as Gemini does); on a phone the history is a button away.
 */
import { useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useNavigate, useParams } from "react-router-dom";
import { BrandMark } from "@/components/shell/BrandMark";
import { navVisible, type NavItem } from "@/components/shell/nav";
import { confirm } from "@/components/ui/Confirm";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Menu } from "@/components/ui/Menu";
import { useDocumentTitle } from "@/components/ui/PageHeader";
import { useKeyboardFit } from "@/lib/keyboardFit";
import { hasRole, useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { Conversation } from "./Conversation";
import { useAssistantOptions, useChatActions, useChats, type AssistantOptions, type ChatRow } from "./data";
import styles from "./assistant.module.css";

export function AssistantPage() {
  const { chatId = null } = useParams();
  const navigate = useNavigate();
  const options = useAssistantOptions();
  const chats = useChats();
  const [historyOpen, setHistoryOpen] = useState(false);
  // Put away on a wide screen until it's shown, and kept as it was left: a phone's history is a drawer instead.
  const [shut, setShut] = useState(() => localStorage.getItem(HISTORY_SHOWN) !== "1");
  const putAway = (away: boolean) => {
    setShut(away);
    localStorage.setItem(HISTORY_SHOWN, away ? "0" : "1");
  };
  const layout = useRef<HTMLDivElement>(null);
  useKeyboardFit(layout);
  const title = chatId ? chats.data?.find((c) => c.id === chatId)?.title ?? null : null;
  useDocumentTitle(title ?? "Assistant");

  return (
    <div ref={layout} className={styles.layout} data-history={historyOpen || undefined} data-shut={shut || undefined}>
      <History chats={chats.data ?? []} current={chatId} onPicked={() => setHistoryOpen(false)} onClose={() => putAway(true)} />
      <section className={styles.conversation}>
        <header className={styles.top}>
          <button type="button" className={`${styles.iconButton} ${styles.historyButton}`} onClick={() => setHistoryOpen(true)} aria-label="Earlier chats">
            <Icon name="history" size={18} />
          </button>
          <button type="button" className={`${styles.iconButton} ${styles.historyOpen}`} onClick={() => putAway(false)} aria-label="Show earlier chats" title="Show earlier chats">
            <Icon name="sidebar" size={18} />
          </button>
          <h1 className={styles.title}>{chatId ? title ?? "" : "New chat"}</h1>
          <span className={styles.grow} />
          {chatId && (
            <Link to="/assistant" className={styles.iconButton} aria-label="New chat" title="New chat">
              <Icon name="compose" size={18} />
            </Link>
          )}
        </header>
        {options.data ? (
          options.data.off_reason ? (
            <Off options={options.data} />
          ) : (
            <Conversation
              key={chatId ?? "new"}
              chatId={chatId}
              options={options.data}
              onChat={(id) => navigate(`/assistant/${id}`, { replace: true })}
              onGone={() => {
                toast.error("That chat isn't there anymore.");
                navigate("/assistant", { replace: true });
              }}
              hello={(composer, send) => <Hello options={options.data!} composer={composer} send={send} />}
            />
          )
        ) : options.error ? (
          <div className={styles.off}><p>{options.error.message}</p></div>
        ) : null}
      </section>
      {historyOpen && <button type="button" className={styles.historyScrim} onClick={() => setHistoryOpen(false)} aria-label="Close earlier chats" />}
    </div>
  );
}

const HISTORY_SHOWN = "crewtavo.assistant.history-shown";

const STARTERS: Array<{ text: string; area: string; icon: IconName } & Pick<NavItem, "roles" | "perm">> = [
  { text: "Who's on tomorrow's schedule, and who still has room?", area: "Schedule", icon: "calendar" },
  { text: "Which invoices are more than 30 days late?", area: "Invoices", icon: "invoice", roles: ["admin", "office"], perm: "invoices" },
  { text: "Which quotes went out over a week ago with no answer yet?", area: "Quotes", icon: "quote", roles: ["admin", "office", "estimator"], perm: "sales" },
  { text: "Who clocked more than 40 hours last week?", area: "Timesheets", icon: "clock", roles: ["admin", "office"], perm: "timesheets" },
];

/**
 * The greeting over a new chat, as Claude's: for the time of day and the day of the week, one of a few
 * picked once for the visit. `{n}` is ", Dana", or nothing without a first name.
 */
const GREETINGS: Array<{ hours: [number, number]; days?: number[]; words: string[] }> = [
  { hours: [0, 4], words: ["Working late{n}?", "Burning the midnight oil{n}?", "Still at it{n}?"] },
  { hours: [5, 7], words: ["Getting started early{n}?", "Up early{n}?", "An early start{n}"] },
  { hours: [8, 11], days: [1], words: ["Happy Monday{n}", "Good morning{n}"] },
  { hours: [8, 11], words: ["Good morning{n}", "Morning{n}"] },
  { hours: [12, 16], days: [5], words: ["Happy Friday{n}", "Good afternoon{n}"] },
  { hours: [12, 16], words: ["Good afternoon{n}", "Afternoon{n}"] },
  { hours: [17, 20], words: ["Good evening{n}", "Evening{n}", "Wrapping up the day{n}?"] },
  { hours: [21, 23], words: ["Working late{n}?", "Good evening{n}", "A late one tonight{n}?"] },
];
const WEEKEND = ["Working the weekend{n}?", "Happy {day}{n}"];

export function greetingFor(now: Date, first: string, pick: number): string {
  const hour = now.getHours();
  const day = now.getDay();
  const weekend = (day === 0 || day === 6) && hour >= 8 && hour <= 20;
  const words = weekend ? WEEKEND : GREETINGS.find((g) => hour >= g.hours[0] && hour <= g.hours[1] && (!g.days || g.days.includes(day)))!.words;
  const chosen = words[Math.floor(pick * words.length) % words.length]!;
  return chosen.replace("{n}", first ? `, ${first}` : "").replace("{day}", now.toLocaleDateString("en-US", { weekday: "long" }));
}

function Hello({ options, composer, send }: { options: AssistantOptions; composer: ReactNode; send: (text: string) => void }) {
  const session = useSession();
  const first = (options.name ?? session.profile.full_name ?? "").trim().split(/\s+/)[0] ?? "";
  const [pick] = useState(Math.random);
  const starters = STARTERS.filter((s) => navVisible(session, { to: "", label: "", icon: s.icon, roles: s.roles, perm: s.perm }));
  return (
    <div className={styles.hello}>
      <div className={styles.glow} aria-hidden="true" />
      <div className={styles.helloHead}>
        <h2 className={styles.helloTitle}>{greetingFor(new Date(), first, pick)}</h2>
        <p className={styles.lede}>What should we get done today?</p>
      </div>
      <div className={styles.helloComposer}>{composer}</div>
      <div className={styles.starters}>
        <div className={styles.startersLabel}>Try</div>
        {starters.map((s) => (
          <button key={s.text} type="button" className={styles.starter} onClick={() => send(s.text)}>
            <Icon name={s.icon} size={16} />
            <span>{s.text}</span>
            <span className={styles.starterArea}>{s.area}</span>
          </button>
        ))}
      </div>
      <p className={styles.fine}>Echo Assistant is an AI and can make mistakes. It sees only what your role can.</p>
    </div>
  );
}

/** Turned off by the company, or no AI connected yet. */
export function Off({ options }: { options: AssistantOptions }) {
  const session = useSession();
  const admin = hasRole(session, "admin");
  return (
    <div className={styles.off}>
      <BrandMark size={28} />
      <h2>{options.on ? "Connect an AI to start" : "The assistant is off"}</h2>
      <p>{options.off_reason}</p>
      {admin && (
        <Link className="btn" to={options.on ? "/apps" : "/settings?tab=assistants"}>
          {options.on ? "Open Apps" : "Open AI settings"}
        </Link>
      )}
    </div>
  );
}

/** Pinned, then today, yesterday, the week and the month before, then older. */
function groupChats(chats: ChatRow[], now = new Date()): Array<[string, ChatRow[]]> {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = day(now);
  const DAY = 86_400_000;
  const groups = new Map<string, ChatRow[]>();
  const put = (label: string, chat: ChatRow) => groups.set(label, [...(groups.get(label) ?? []), chat]);
  for (const chat of chats) {
    if (chat.pinned) {
      put("Pinned", chat);
      continue;
    }
    const at = day(new Date(chat.updated_at));
    put(at >= today ? "Today" : at >= today - DAY ? "Yesterday" : at >= today - 7 * DAY ? "Previous 7 days" : at >= today - 30 * DAY ? "Previous 30 days" : "Older", chat);
  }
  return [...groups];
}

function History({ chats, current, onPicked, onClose }: { chats: ChatRow[]; current: string | null; onPicked: () => void; onClose: () => void }) {
  const [search, setSearch] = useState("");
  const words = search.trim().toLowerCase();
  const shown = words ? chats.filter((c) => c.title.toLowerCase().includes(words)) : chats;
  return (
    <nav className={styles.history} aria-label="Earlier chats">
      <div className={styles.historyTop}>
        <h2>Assistant</h2>
        <Link to="/assistant" className={styles.iconButton} onClick={onPicked} aria-label="New chat" title="New chat">
          <Icon name="compose" size={18} />
        </Link>
        <button type="button" className={`${styles.iconButton} ${styles.historyClose}`} onClick={onClose} aria-label="Hide earlier chats" title="Hide earlier chats">
          <Icon name="sidebar" size={18} />
        </button>
      </div>
      {chats.length > 6 && (
        <label className={styles.historySearch}>
          <Icon name="search" size={14} />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search chats" aria-label="Search chats" />
        </label>
      )}
      <div className={styles.historyList}>
        {groupChats(shown).map(([label, rows]) => (
          <div key={label}>
            <div className={styles.historyLabel}>{label}</div>
            {rows.map((chat) => (
              <HistoryRow key={chat.id} chat={chat} current={chat.id === current} onPicked={onPicked} />
            ))}
          </div>
        ))}
        {words && !shown.length && <p className={styles.historyNone}>No chats match “{search.trim()}”.</p>}
      </div>
      <div className={styles.historyFoot}>
        <Link to="/settings?tab=assistants" className={styles.historyRow}>
          <Icon name="settings" size={16} />
          <span>AI settings</span>
        </Link>
      </div>
    </nav>
  );
}

function HistoryRow({ chat, current, onPicked }: { chat: ChatRow; current: boolean; onPicked: () => void }) {
  const navigate = useNavigate();
  const actions = useChatActions();
  const [renaming, setRenaming] = useState(false);
  const failed = (e: Error) => toast.error(e.message);

  if (renaming) {
    const save = (value: string) => {
      setRenaming(false);
      const title = value.trim().slice(0, 120);
      if (title && title !== chat.title) actions.rename(chat.id, title).catch(failed);
    };
    return (
      <input
        className={styles.historyRename}
        defaultValue={chat.title}
        aria-label="Chat name"
        autoFocus
        maxLength={120}
        onFocus={(e) => e.target.select()}
        onBlur={(e) => save(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save(e.currentTarget.value);
          if (e.key === "Escape") setRenaming(false);
        }}
      />
    );
  }

  const remove = async () => {
    const ok = await confirm({ title: "Delete this chat?", body: "Its messages go too. Anything it changed in Echo Glass stays changed.", confirmLabel: "Delete", danger: true });
    if (!ok) return;
    try {
      await actions.remove(chat.id);
    } catch (error) {
      return failed(error as Error);
    }
    if (current) navigate("/assistant", { replace: true });
  };

  return (
    <div className={styles.historyItem} data-current={current || undefined}>
      <NavLink to={`/assistant/${chat.id}`} className={styles.historyRow} onClick={onPicked} aria-current={current ? "page" : undefined}>
        <span>{chat.title}</span>
      </NavLink>
      <Menu
        label={`More for ${chat.title}`}
        title={chat.title}
        triggerClassName={styles.historyMore}
        trigger={<Icon name="more" size={16} />}
        items={[
          { label: "Rename", icon: "edit", onSelect: () => setRenaming(true) },
          { label: chat.pinned ? "Unpin" : "Pin", icon: chat.pinned ? "unpin" : "pushpin", onSelect: () => void actions.pin(chat.id, !chat.pinned).catch(failed) },
          { separator: true },
          { label: "Delete", icon: "trash", danger: true, onSelect: () => void remove() },
        ]}
      />
    </div>
  );
}

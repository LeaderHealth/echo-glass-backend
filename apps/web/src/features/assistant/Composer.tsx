/**
 * Where a question is typed: a rounded box (as in Gemini) with what the chat may change on the left
 * and which model answers on the right, both a tap away and seen before sending.
 */
import { CHAT_LEVELS_UNDER, CHAT_THINKING, type ChatContext, type ChatLevel, type ChatModel, type ChatThinking } from "@crewtavo/core/assistantChat";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Menu, type MenuEntry } from "@/components/ui/Menu";
import { TEAM_LIMITS_NOTE, TeamAiLimits } from "@/features/apps/TeamAiLimits";
import { hasRole, useSession } from "@/lib/session";
import { modelPrice, withRecent, type AssistantArea, type AssistantOptions, type ChatPrefs } from "./data";
import { ModelBrowser } from "./ModelBrowser";
import styles from "./assistant.module.css";

export const LEVELS: Record<ChatLevel, { label: string; icon: IconName; about: string }> = {
  read: { label: "Look only", icon: "eye", about: "Reads and answers. Changes nothing." },
  ask: { label: "Ask first", icon: "shieldCheck", about: "Drafts each change and waits for your OK." },
  changes: { label: "Make changes", icon: "edit", about: "Adds and edits on its own. Asks before deleting, sending or anything with money." },
  areas: { label: "Chosen areas", icon: "checklist", about: "Changes the areas you pick on its own and asks about the rest." },
  full: { label: "Full access", icon: "bolt", about: "Anything you can do, including deleting, money and sending. Asks only before a campaign." },
};

const THINKING: Record<ChatThinking, { label: string; about: string }> = {
  off: { label: "Quick", about: "Answers fast, with little thinking" },
  standard: { label: "Standard", about: "Thinks before it plans changes" },
  extended: { label: "Extended", about: "Takes longer; for quotes, reports and setup" },
};

export const CONTEXT_ICONS: Record<ChatContext["kind"], IconName> = { job: "job", client: "clients", quote: "quote", invoice: "invoice", request: "requests" };

export function Composer({
  options,
  prefs,
  setPrefs,
  model,
  busy,
  onSend,
  onStop,
  draft = "",
  context,
  onDropContext,
  placeholder = "Ask Crewtavo",
  autoFocus,
}: {
  options: AssistantOptions;
  prefs: ChatPrefs;
  setPrefs: (change: Partial<ChatPrefs>) => void;
  model: ChatModel | null;
  busy: boolean;
  /** False (in time) when the question didn't go: the words come back to the box. */
  onSend: (text: string) => Promise<boolean>;
  /** While an answer is being written here: stops it. */
  onStop?: () => void;
  /** What the box starts with. */
  draft?: string;
  context?: ChatContext | null;
  onDropContext?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState(draft);
  const box = useRef<HTMLTextAreaElement>(null);
  const ready = Boolean(text.trim()) && !busy && Boolean(model);

  // Grows with what's typed, up to a point, then scrolls.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const send = () => {
    if (!ready) return;
    const sent = text.trim();
    setText("");
    void onSend(sent).then((ok) => {
      if (!ok) setText((now) => now || sent);
    });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // On a phone Return is a new line, as in team chat: the button sends.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia("(pointer: coarse)").matches) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className={styles.composer}>
      {context && (
        <div className={styles.composerContext}>
          <span className={styles.contextChip}>
            <Icon name={CONTEXT_ICONS[context.kind]} size={13} />
            <span>{context.label}</span>
            {onDropContext && (
              <button type="button" onClick={onDropContext} aria-label={`Don't ask about ${context.label}`}>
                <Icon name="x" size={12} />
              </button>
            )}
          </span>
        </div>
      )}
      <textarea
        ref={box}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label="Message to Crewtavo's AI"
        maxLength={20_000}
        autoFocus={autoFocus}
      />
      <div className={styles.composerBar}>
        <AccessPicker options={options} prefs={prefs} setPrefs={setPrefs} />
        <span className={styles.grow} />
        <ModelPicker options={options} prefs={prefs} setPrefs={setPrefs} model={model} />
        {busy && onStop ? (
          <button type="button" className={styles.send} data-ready onClick={onStop} aria-label="Stop answering" title="Stop">
            <Icon name="stop" size={16} filled />
          </button>
        ) : (
          <button type="button" className={styles.send} data-ready={ready || undefined} onClick={send} disabled={!ready} aria-label={busy ? "Still answering" : "Send"}>
            <Icon name="arrowUp" size={18} bold />
          </button>
        )}
      </div>
    </div>
  );
}

function AccessPicker({ options, prefs, setPrefs }: { options: AssistantOptions; prefs: ChatPrefs; setPrefs: (change: Partial<ChatPrefs>) => void }) {
  const session = useSession();
  const [team, setTeam] = useState(false);
  const { access } = prefs;
  // As far as the company lets this person's role go (the API holds them to the same).
  const allowed = options.read_only ? CHAT_LEVELS_UNDER.read : CHAT_LEVELS_UNDER[options.limit ?? "full"];
  const top = allowed.at(-1) ?? "read";
  const level: ChatLevel = allowed.includes(access.level) ? access.level : top;
  const chosen = level === "areas" ? access.areas.filter((key) => options.areas.some((a) => a.key === key)) : [];
  const lockedWhy = options.read_only ? "Your admins set the assistant to look only." : top !== "full" ? `For your role, your admins allow up to ${LEVELS[top].label}.` : undefined;

  const toggle = (key: AssistantArea["key"]) => {
    const was = access.level === "areas" ? access.areas : [];
    const areas = was.includes(key) ? was.filter((k) => k !== key) : [...was, key];
    setPrefs({ access: areas.length ? { level: "areas", areas } : { level: "ask", areas: [] } });
  };

  const groups = [...new Set(options.areas.map((a) => a.group))];
  const areaItems: MenuEntry[] = groups.flatMap((group) => [
    { heading: group },
    ...options.areas.filter((a) => a.group === group).map((a) => ({ label: a.label, checkbox: true, checked: chosen.includes(a.key), onSelect: () => toggle(a.key) })),
  ]);

  const items: MenuEntry[] = [
    { heading: "In this chat, Crewtavo can" },
    ...(["read", "ask", "changes", "full"] as const).map((key) => ({
      label: LEVELS[key].label,
      icon: LEVELS[key].icon,
      description: LEVELS[key].about,
      checked: level === key,
      disabled: !allowed.includes(key),
      title: allowed.includes(key) ? undefined : lockedWhy,
      onSelect: () => setPrefs({ access: { level: key, areas: access.areas } }),
    })),
    { separator: true },
    { label: "Choose what it can change", icon: "checklist", end: chosen.length ? `${chosen.length} on` : undefined, items: areaItems, disabled: !allowed.includes("areas"), hidden: !options.areas.length },
    { separator: true },
    { label: "What your team can do", icon: "users", description: "How far AI goes for each role", onSelect: () => setTeam(true), hidden: !hasRole(session, "admin") },
  ];

  const label = level === "areas" ? (chosen.length === 1 ? options.areas.find((a) => a.key === chosen[0])!.label : `${chosen.length} areas`) : LEVELS[level].label;
  return (
    <>
    <Menu
      items={items}
      label="What Crewtavo can change in this chat"
      title="In this chat, Crewtavo can"
      align="start"
      triggerClassName={styles.pill}
      trigger={
        <span className={styles.pillInner} data-level={level}>
          <Icon name={LEVELS[level].icon} size={16} />
          <span>{label}</span>
          <Icon name="chevronDown" size={12} />
        </span>
      }
      footer={{ text: lockedWhy && !options.read_only ? `Up to ${LEVELS[top].label} for your role.` : "Never more than your role allows." }}
    />
    <Dialog open={team} onClose={() => setTeam(false)} title="What your team can do with AI" description="Each person picks up to this in a chat, and never past their own role.">
      <div className="dialog-body">
        <TeamAiLimits />
        <p className={styles.teamNote}>{TEAM_LIMITS_NOTE}</p>
      </div>
    </Dialog>
    </>
  );
}

/** How many of OpenRouter's models the menu itself shows: the ones this person picked, then its most used. The rest are in All models. */
const ROUTED_IN_MENU = 4;

function ModelPicker({ options, prefs, setPrefs, model }: { options: AssistantOptions; prefs: ChatPrefs; setPrefs: (change: Partial<ChatPrefs>) => void; model: ChatModel | null }) {
  const [browsing, setBrowsing] = useState(false);
  const group = (service: ChatModel["service"], heading: string): MenuEntry[] => {
    const models = options.models.filter((m) => m.service === service);
    if (!models.length) return [];
    return [
      { heading },
      ...models.map((m) => ({ label: m.name, description: m.about || undefined, checked: m.id === model?.id, onSelect: () => setPrefs({ model: m.id }) })),
    ];
  };
  const more = options.more_models ?? 0;
  const routed = more ? [...prefs.recent, ...options.models.filter((m) => m.service === "openrouter")].filter((m, i, all) => all.findIndex((o) => o.id === m.id) === i).slice(0, ROUTED_IN_MENU) : [];
  const items: MenuEntry[] = [
    ...group("claude", "Claude"),
    { separator: true },
    ...group("chatgpt", "ChatGPT"),
    { separator: true },
    { heading: "OpenRouter", hidden: !more },
    ...routed.map((m) => ({ label: m.name, description: [m.maker, modelPrice(m)].filter(Boolean).join(" · ") || undefined, checked: m.id === model?.id, onSelect: () => setPrefs({ model: m.id }) })),
    { label: "All models", icon: "search" as const, end: String(more), onSelect: () => setBrowsing(true), hidden: !more },
    { separator: true },
    {
      label: "Thinking",
      icon: "sparkle",
      end: THINKING[prefs.thinking].label,
      items: CHAT_THINKING.map((key) => ({ label: THINKING[key].label, description: THINKING[key].about, checked: prefs.thinking === key, onSelect: () => setPrefs({ thinking: key }) })),
    },
  ];
  return (
    <>
      <Menu
        items={items}
        label="Which AI answers"
        title="Model"
        triggerClassName={styles.pill}
        trigger={
          <span className={styles.pillInner}>
            <span className={styles.pillModel}>{model?.name ?? "No model"}</span>
            <Icon name="chevronDown" size={12} />
          </span>
        }
        footer={{ text: "Each AI service bills your company." }}
      />
      {more > 0 && <ModelBrowser open={browsing} onClose={() => setBrowsing(false)} current={model?.id ?? null} recent={prefs.recent} onPick={(m) => setPrefs({ model: m.id, recent: withRecent(prefs.recent, m) })} />}
    </>
  );
}

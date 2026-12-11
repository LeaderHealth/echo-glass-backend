/**
 * Where a question is typed: a rounded box (as in Gemini) with what the chat may change on the left
 * and which model answers on the right, both a tap away and seen before sending. Photos and files
 * go with a question from the + button, dropped on the box or pasted into it; each is stored as
 * it's attached (data.ts attach), so sending doesn't wait on it.
 */
import { CHAT_FILES_MOST, CHAT_LEVELS_UNDER, CHAT_PHOTO_TYPES, CHAT_TEXT_ENDINGS, CHAT_THINKING, chatFileKind, modelTakes, type ChatContext, type ChatFile, type ChatFileKind, type ChatLevel, type ChatModel, type ChatThinking } from "@crewtavo/core/assistantChat";
import { CHAT_DOCUMENT_LABELS, chatDocumentType, fileSize } from "@crewtavo/core/chatContent";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Menu, type MenuEntry } from "@/components/ui/Menu";
import { TEAM_LIMITS_NOTE, TeamAiLimits } from "@/features/apps/TeamAiLimits";
import { DOCUMENT_ICONS } from "@/features/chat/ChatFiles";
import { t } from "@/lib/i18n";
import { hasRole, useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { attach, modelPrice, unattach, useFileLinks, withRecent, type AssistantArea, type AssistantOptions, type ChatPrefs } from "./data";
import { ModelBrowser } from "./ModelBrowser";
import styles from "./assistant.module.css";

/** What a box kept (Composer's keep), or null for nothing usable. */
export function readKept(key: string): { text: string; files: ChatFile[] } | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) ?? "null") as { text?: unknown; files?: unknown } | null;
    if (!v || typeof v.text !== "string" || !Array.isArray(v.files)) return null;
    const files = v.files.filter((f): f is ChatFile => Boolean(f) && typeof f.path === "string" && typeof f.name === "string" && typeof f.type === "string" && typeof f.size === "number");
    return { text: v.text.slice(0, 20_000), files: files.slice(0, CHAT_FILES_MOST) };
  } catch {
    return null;
  }
}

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

/** What the file picker offers: the photos, PDFs and text files the chat takes (core chatFileKind). */
const ACCEPT = [...CHAT_PHOTO_TYPES, "application/pdf", ...CHAT_TEXT_ENDINGS.map((ending) => `.${ending}`)].join(",");

/** A photo or file on its way with the question: `file` once it's stored. */
interface Attached {
  key: string;
  name: string;
  kind: ChatFileKind;
  /** A photo as this device has it, to show while it's stored. */
  preview?: string;
  file?: ChatFile;
}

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
  draftFiles = [],
  context,
  onDropContext,
  placeholder = "Ask Echo Assistant",
  autoFocus,
  keep,
}: {
  options: AssistantOptions;
  prefs: ChatPrefs;
  setPrefs: (change: Partial<ChatPrefs>) => void;
  model: ChatModel | null;
  busy: boolean;
  /** False (in time) when the question didn't go: the words and what was attached come back to the box. */
  onSend: (text: string, files: ChatFile[]) => Promise<boolean>;
  /** While an answer is being written here: stops it. */
  onStop?: () => void;
  /** What the box starts with. */
  draft?: string;
  draftFiles?: ChatFile[];
  context?: ChatContext | null;
  onDropContext?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  /** Where what's typed and attached is kept for the tab (sessionStorage), so it's still there after another screen. */
  keep?: string;
}) {
  const { company, userId } = useSession();
  const [kept] = useState(() => (keep && !draft && !draftFiles.length ? readKept(keep) : null));
  const [text, setText] = useState(kept?.text ?? draft);
  const [attached, setAttached] = useState<Attached[]>(() => (kept?.files ?? draftFiles).flatMap((file) => { const kind = chatFileKind(file); return kind ? [{ key: file.path, name: file.name, kind, file }] : []; }));
  useEffect(() => {
    if (!keep) return;
    const files = attached.flatMap((a) => (a.file ? [a.file] : []));
    if (text || files.length) sessionStorage.setItem(keep, JSON.stringify({ text, files }));
    else sessionStorage.removeItem(keep);
  }, [keep, text, attached]);
  const [over, setOver] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const links = useFileLinks(attached.flatMap((a) => (a.file ? [a.file] : [])));
  // One the model picked can't be shown: said under them, and the question waits.
  const cant = attached.find((a) => !modelTakes(model, a.kind));
  const ready = Boolean(text.trim() || attached.length) && attached.every((a) => a.file) && !cant && !busy && Boolean(model);

  const add = (files: File[]) => {
    const room = Math.max(0, CHAT_FILES_MOST - attached.length);
    if (files.length > room) toast.error(`Up to ${CHAT_FILES_MOST} photos and files go with a question.`);
    for (const file of files.slice(0, room)) {
      const kind = chatFileKind(file);
      if (!kind) {
        toast.error(`Echo Assistant can't read ${file.name}. It takes photos, PDFs and text files.`);
        continue;
      }
      const key = crypto.randomUUID();
      const preview = kind === "photo" ? URL.createObjectURL(file) : undefined;
      setAttached((was) => [...was, { key, name: file.name, kind, preview }]);
      attach(company.id, userId, file, preview).then(
        (stored) => setAttached((was) => was.map((a) => (a.key === key ? { ...a, file: stored } : a))),
        (error: Error) => {
          setAttached((was) => was.filter((a) => a.key !== key));
          toast.error(error.message);
        },
      );
    }
  };
  const remove = (gone: Attached) => {
    setAttached((was) => was.filter((a) => a.key !== gone.key));
    if (gone.file) unattach(gone.file);
  };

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
    const files = attached;
    setText("");
    setAttached([]);
    // Now, not in the effect: a first question moves the box, and the new one reads what's kept as it starts.
    if (keep) sessionStorage.removeItem(keep);
    void onSend(sent, files.map((a) => a.file!)).then((ok) => {
      if (ok) return;
      setText((now) => now || sent);
      setAttached((now) => (now.length ? now : files));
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
    <div
      className={styles.composer}
      data-over={over || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setOver(false);
        add([...e.dataTransfer.files]);
      }}
    >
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
      {attached.length > 0 && (
        <ul className={styles.attached} aria-label="Going with your question">
          {attached.map((a) => (
            <li key={a.key} className={styles.attachedItem} data-kind={a.kind} data-storing={!a.file || undefined}>
              {a.kind === "photo" ? (
                <img src={a.preview ?? (a.file && links[a.file.path])} alt={a.name} />
              ) : (
                <>
                  <span className={styles.attachedIcon} data-kind={chatDocumentType(a)} aria-hidden="true"><Icon name={DOCUMENT_ICONS[chatDocumentType(a)]} size={18} /></span>
                  <span className={styles.attachedText}>
                    <strong>{a.name}</strong>
                    <span>{[t(CHAT_DOCUMENT_LABELS[chatDocumentType(a)]), fileSize(a.file?.size)].filter(Boolean).join(" · ")}</span>
                  </span>
                </>
              )}
              {!a.file && <span className="spinner" role="status" aria-label={`Adding ${a.name}`} />}
              <button type="button" onClick={() => remove(a)} aria-label={`Take ${a.name} off`} title="Take off">
                <Icon name="x" size={12} bold />
              </button>
            </li>
          ))}
        </ul>
      )}
      {cant && model && (
        <p className={styles.attachedCant} role="status">
          {model.name} can't {cant.kind === "photo" ? "see photos" : "read PDFs"}. Pick another model, or take {cant.name} off.
        </p>
      )}
      <textarea
        ref={box}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          // A screenshot or a copied file. Words copied from a document often bring a picture of themselves along: those paste as words.
          if (!e.clipboardData.files.length || e.clipboardData.getData("text/plain")) return;
          e.preventDefault();
          add([...e.clipboardData.files]);
        }}
        placeholder={placeholder}
        aria-label="Message to Echo Assistant, Echo Glass's AI"
        maxLength={20_000}
        autoFocus={autoFocus}
      />
      <div className={styles.composerBar}>
        {/* A phone's own sheet offers its camera, photos and files. */}
        <input ref={picker} type="file" hidden multiple accept={ACCEPT} onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
        <button type="button" className={styles.attach} onClick={() => picker.current?.click()} disabled={attached.length >= CHAT_FILES_MOST} aria-label="Attach photos or files" title="Attach photos or files">
          <Icon name="plus" size={18} />
        </button>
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
    { heading: "In this chat, Echo Assistant can" },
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
      label="What Echo Assistant can change in this chat"
      title="In this chat, Echo Assistant can"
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

/** How many of OpenRouter's and of Ollama's models the menu itself shows: the ones this person picked, then the server's few. The rest are in All models. */
const ROUTED_IN_MENU = 4;
const OLLAMA_IN_MENU = 6;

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
  const few = (service: ChatModel["service"], most: number) =>
    [...(more ? prefs.recent : []), ...options.models].filter((m) => m.service === service).filter((m, i, all) => all.findIndex((o) => o.id === m.id) === i).slice(0, most);
  const routed = few("openrouter", ROUTED_IN_MENU);
  const pick = (m: ChatModel, description: string) => ({ label: m.name, description: description || undefined, checked: m.id === model?.id, onSelect: () => setPrefs({ model: m.id }) });
  // The company's own names for models are the whole list, shown as models are: no apps to group them by, nothing of what's behind them.
  const named = options.models.some((m) => m.target);
  const items: MenuEntry[] = named ? options.models.filter((m) => m.service !== "plan").map((m) => pick(m, m.about)) : [
    ...group("claude", "Claude"),
    { separator: true },
    ...group("chatgpt", "ChatGPT"),
    { separator: true },
    { heading: "Ollama" },
    ...few("ollama", OLLAMA_IN_MENU).map((m) => pick(m, m.about)),
    { separator: true },
    { heading: "OpenRouter" },
    ...routed.map((m) => pick(m, [m.maker, modelPrice(m)].filter(Boolean).join(" · "))),
  ];
  // The person's own ChatGPT plan: theirs, so after the company's, under its own heading.
  const plan = group("plan", "Your ChatGPT plan");
  if (plan.length) items.push({ separator: true }, ...plan);
  items.push(
    { separator: true, hidden: !more },
    { label: "All models", icon: "search" as const, end: String(more), onSelect: () => setBrowsing(true), hidden: !more },
    { separator: true },
    {
      label: "Thinking",
      icon: "sparkle",
      end: THINKING[prefs.thinking].label,
      items: CHAT_THINKING.map((key) => ({ label: THINKING[key].label, description: THINKING[key].about, checked: prefs.thinking === key, onSelect: () => setPrefs({ thinking: key }) })),
    },
  );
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
        footer={{ text: model?.service === "plan" ? "Your ChatGPT plan pays for this one." : "Each AI service bills your company." }}
      />
      {more > 0 && <ModelBrowser open={browsing} onClose={() => setBrowsing(false)} current={model?.id ?? null} recent={prefs.recent} onPick={(m) => setPrefs({ model: m.id, recent: withRecent(prefs.recent, m) })} />}
    </>
  );
}

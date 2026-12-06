/**
 * A chat's messages: the person's in a soft bubble on the right, Crewtavo's answers with its mark
 * on the left and no bubble. An answer shows what it looked at (folded), its words, the changes it
 * wants an OK for, and, under the last one, asking again and the tries it has had (2 / 2).
 */
import { markdownToGuide } from "@crewtavo/core/markdown";
import { chatFileKind, type ChatChange, type ChatFile, type ChatMessage, type ChatModel } from "@crewtavo/core/assistantChat";
import { useMemo, useState, type MouseEvent } from "react";
import { useNavigate } from "react-router-dom";
import { BrandMark } from "@/components/shell/BrandMark";
import { Icon, type IconName } from "@/components/ui/Icon";
import { FileCard, viewerFile } from "@/features/chat/ChatFiles";
import { FileViewer } from "@/features/files/FileViewer";
import { isAppPath, sanitizeHtml } from "@/lib/html";
import { useSession } from "@/lib/session";
import { useFailure, useFileLinks } from "./data";
import styles from "./assistant.module.css";

export interface ThreadActions {
  retry: (answer: ChatMessage) => void;
  decide: (answer: ChatMessage, approve: string[]) => void;
  show: (answer: ChatMessage) => void;
}

/** A link to a screen in Crewtavo opens it here, without reloading the app; ⌘-click still opens a tab. */
function useAppLinks() {
  const navigate = useNavigate();
  return (e: MouseEvent) => {
    const href = (e.target as Element).closest("a")?.getAttribute("href");
    if (!href || !isAppPath(href) || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
}

/** An answer still marked as being written this long after it began, and not being written here, was cut off (the server restarted, say): it shows as stopped, with Ask again. */
const STALE_MS = 10 * 60_000;

export function Thread({ messages, models, busy, actions }: { messages: ChatMessage[]; models: ChatModel[]; busy: boolean; actions: ThreadActions }) {
  const questions = messages.filter((m) => m.role === "user");
  const lastQuestion = questions.at(-1);
  return (
    <>
      {questions.map((q) => {
        const tries = messages.filter((m) => m.reply_to === q.id);
        const shown = tries.find((a) => a.current) ?? tries.at(-1);
        const last = q === lastQuestion;
        return (
          <div key={q.id}>
            <div className={styles.question}>
              <SentFiles files={q.files ?? []} />
              {q.text && <div className={styles.bubble}>{q.text}</div>}
            </div>
            {shown && <Answer answer={shown} tries={last ? tries : [shown]} last={last} busy={busy} models={models} actions={actions} />}
          </div>
        );
      })}
    </>
  );
}

/** What went with a question: photos as thumbnails, files as cards. Each opens in the app's own file viewer. */
function SentFiles({ files }: { files: ChatFile[] }) {
  const { company } = useSession();
  const links = useFileLinks(files);
  const [open, setOpen] = useState<ChatFile | null>(null);
  if (!files.length) return null;
  const photos = files.filter((f) => chatFileKind(f) === "photo");
  return (
    <div className={styles.sent}>
      {photos.length > 0 && (
        <div className={styles.sentPhotos} data-many={photos.length > 1 || undefined}>
          {photos.map((f) => (
            <button key={f.path} type="button" onClick={() => setOpen(f)} aria-label={`Open ${f.name}`}>
              {links[f.path] && <img src={links[f.path]} alt={f.name} loading="lazy" />}
            </button>
          ))}
        </div>
      )}
      {files.filter((f) => !photos.includes(f)).map((f) => <FileCard key={f.path} file={f} />)}
      {open && <FileViewer file={viewerFile(open, company.id)} canEdit={false} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The question asked before the chat exists, while its answer starts. */
export function Asking({ text, files = [] }: { text: string; files?: ChatFile[] }) {
  return (
    <>
      <div className={styles.question}>
        <SentFiles files={files} />
        {text && <div className={styles.bubble}>{text}</div>}
      </div>
      <div className={styles.answer}>
        <span className={styles.who}><BrandMark size={19} /></span>
        <div className={styles.say}>
          <Working />
        </div>
      </div>
    </>
  );
}

function Working({ label = "Thinking" }: { label?: string }) {
  return (
    <p className={styles.working} role="status">
      {label}
      <span aria-hidden="true">…</span>
    </p>
  );
}

function Answer({ answer, tries, last, busy, models, actions }: { answer: ChatMessage; tries: ChatMessage[]; last: boolean; busy: boolean; models: ChatModel[]; actions: ThreadActions }) {
  const failure = useFailure(answer.id);
  const stale = answer.state === "working" && !busy && Date.now() - Date.parse(answer.created_at) > STALE_MS;
  const working = answer.state === "working" && !stale;
  const waiting = answer.changes.filter((c) => c.state === "waiting");
  const settled = answer.changes.filter((c) => c.state !== "waiting");
  const html = useMemo(() => (answer.text ? sanitizeHtml(markdownToGuide(answer.text, { chat: true }).html) : ""), [answer.text]);
  const at = tries.indexOf(answer);
  // An answer records the real model; the menu may offer it under the company's name for it.
  const model = models.find((m) => m.id === answer.model || m.target?.id === answer.model)?.name ?? answer.model;
  const onLink = useAppLinks();

  return (
    <div className={styles.answer} aria-busy={working || undefined}>
      <span className={styles.who}><BrandMark size={19} /></span>
      <div className={styles.say}>
        <Thought answer={answer} working={working} />
        <Steps answer={answer} working={working} />
        {html && <div className={`prose ${styles.prose}`} onClick={onLink} dangerouslySetInnerHTML={{ __html: html }} />}
        {working && !answer.text && !(answer.thought?.text && !answer.steps.length) && <Working label={answer.steps.length ? "Working" : "Thinking"} />}
        {settled.length > 0 && (
          <ul className={styles.settled}>
            {settled.map((change) => (
              <Settled key={change.id} change={change} />
            ))}
          </ul>
        )}
        {answer.state === "waiting" && waiting.length > 0 && <Approval key={waiting.map((c) => c.id).join()} changes={waiting} busy={busy} onDecide={(ids) => actions.decide(answer, ids)} />}
        {(answer.state === "failed" || stale) && (
          <p className={styles.failed}>
            <Icon name="alertCircle" size={16} />
            <span>{failure ?? (answer.text ? "It stopped before it finished." : "This answer stopped before it finished. Try again.")}</span>
          </p>
        )}
        {!working && answer.state !== "waiting" && (
          <div className={styles.acts}>
            {answer.text && <CopyButton text={answer.text} />}
            {last && (
              <button type="button" className={styles.iconButton} onClick={() => actions.retry(answer)} disabled={busy} aria-label="Ask again" title="Ask again">
                <Icon name="refresh" size={16} />
              </button>
            )}
            {last && tries.length > 1 && (
              <span className={styles.versions}>
                <button type="button" className={styles.iconButton} onClick={() => actions.show(tries[at - 1]!)} disabled={busy || at === 0} aria-label="Earlier try">
                  <Icon name="chevronLeft" size={14} />
                </button>
                <span>{at + 1} / {tries.length}</span>
                <button type="button" className={styles.iconButton} onClick={() => actions.show(tries[at + 1]!)} disabled={busy || at === tries.length - 1} aria-label="Later try">
                  <Icon name="chevronRight" size={14} />
                </button>
              </span>
            )}
            {model && <span className={styles.by}>{model}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "Thought for 12s": 0.4s is "a moment", a minute and more "1m 5s". */
export function thoughtFor(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 1) return "Thought for a moment";
  return s < 60 ? `Thought for ${s}s` : `Thought for ${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`;
}

/** What it thought before answering (the service's summary of it), folded to one line as ChatGPT does. */
function Thought({ answer, working }: { answer: ChatMessage; working: boolean }) {
  const [open, setOpen] = useState(false);
  const onLink = useAppLinks();
  const thought = answer.thought;
  const html = useMemo(() => (open && thought?.text ? sanitizeHtml(markdownToGuide(thought.text, { chat: true }).html) : ""), [open, thought?.text]);
  if (!thought?.text && !thought?.ms) return null;
  const thinking = working && !answer.text && !answer.steps.length;
  return (
    <>
      <button type="button" className={styles.did} aria-expanded={open} onClick={() => setOpen(!open)} disabled={!thought.text} data-working={thinking || undefined}>
        <span>{thinking ? "Thinking…" : thoughtFor(thought.ms)}</span>
        {thought.text && <Icon name="chevronRight" size={14} className={styles.chevron} />}
      </button>
      {open && <div className={`prose ${styles.prose} ${styles.thought}`} onClick={onLink} dangerouslySetInnerHTML={{ __html: html }} />}
    </>
  );
}

/** What it looked at and did on the way, folded to one line. */
function Steps({ answer, working }: { answer: ChatMessage; working: boolean }) {
  const [open, setOpen] = useState(false);
  const steps = answer.steps;
  if (!steps.length) return null;
  const summary = working ? steps.at(-1)!.label : steps.length === 1 ? steps[0]!.label : `${steps[0]!.label} and ${steps.length - 1} more`;
  return (
    <>
      <button type="button" className={styles.did} aria-expanded={open} onClick={() => setOpen(!open)} data-working={working || undefined}>
        <Icon name="chevronRight" size={14} className={styles.chevron} />
        <span>{summary}</span>
      </button>
      {open && (
        <ul className={styles.steps}>
          {steps.map((step, i) => (
            <li key={i}>
              <Icon name={step.ok ? "check" : "alert"} size={14} />
              {step.label}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const changeIcon = (tool: string): IconName =>
  /^(delete|remove|archive|cancel)_/.test(tool) ? "trash" : /^(send|text|email)_/.test(tool) ? "send" : /schedule|visit/.test(tool) ? "calendar" : /^(create|add)_/.test(tool) ? "plus" : "edit";

/** Changes waiting for the person's OK: the one boxed thing in a conversation. */
function Approval({ changes, busy, onDecide }: { changes: ChatChange[]; busy: boolean; onDecide: (approve: string[]) => void }) {
  const [picked, setPicked] = useState(() => new Set(changes.map((c) => c.id)));
  const several = changes.length > 1;
  const flip = (id: string) => setPicked((was) => {
    const next = new Set(was);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  return (
    <section className={styles.ask} aria-label="Needs your OK">
      <header className={styles.askHead}>
        <Icon name="alertCircle" size={16} />
        <span>Needs your OK</span>
        <span className={styles.askCount}>{several ? `${changes.length} changes` : "1 change"}</span>
      </header>
      {changes.map((change) => (
        <div key={change.id} className={styles.change}>
          {several ? (
            <input type="checkbox" className={styles.changeCheck} checked={picked.has(change.id)} onChange={() => flip(change.id)} aria-label={`Make this change: ${change.label}`} />
          ) : (
            <span className={styles.changeIcon}><Icon name={changeIcon(change.tool)} size={16} /></span>
          )}
          <div className={styles.changeBody}>
            <div className={styles.changeTitle}>{change.label}</div>
            {/* Its own words for the change, shown as its words: what will happen is the title and the lines under it, which Crewtavo wrote. */}
            {change.summary && <div className={styles.changeSummary}>“{change.summary}”</div>}
            {change.details.length > 0 && (
              <dl className={styles.lines}>
                {change.details.map(([key, value]) => (
                  <div key={key} className={styles.line} data-long={value.length > 80 || undefined}>
                    <dt>{key}</dt>
                    <dd><Long text={value} /></dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </div>
      ))}
      <footer className={styles.askFoot}>
        <button type="button" className="btn btn-ghost" onClick={() => onDecide([])} disabled={busy}>Skip</button>
        <button type="button" className="btn btn-primary" onClick={() => onDecide([...picked])} disabled={busy || !picked.size}>
          {several ? `Approve ${picked.size} of ${changes.length}` : "Approve"}
        </button>
      </footer>
    </section>
  );
}

/** A long value (a message's whole text, say) cut to its start, with the rest one press away: all of it is what the OK covers. */
function Long({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  if (all || text.length <= 320) return <>{text}</>;
  return (
    <>
      {text.slice(0, 280)}…{" "}
      <button type="button" className={styles.more} onClick={() => setAll(true)}>Show all</button>
    </>
  );
}

function Settled({ change }: { change: ChatChange }) {
  // What it was (Crewtavo's name for it), then its own words for it.
  const what = change.summary ? `${change.label}: “${change.summary}”` : change.label;
  if (change.state === "done")
    return (
      <li data-state="done">
        <Icon name="check" size={16} />
        <span>{what}</span>
      </li>
    );
  if (change.state === "skipped")
    return (
      <li data-state="skipped">
        <Icon name="x" size={16} />
        <span>Skipped: {what}</span>
      </li>
    );
  return (
    <li data-state="failed">
      <Icon name="alertCircle" size={16} />
      <span>{what}{change.note ? ` ${change.note}` : " didn't work."}</span>
    </li>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard (an old browser or an insecure page): nothing to say.
    }
  };
  return (
    <button type="button" className={styles.iconButton} onClick={copy} aria-label={copied ? "Copied" : "Copy"} title={copied ? "Copied" : "Copy"}>
      <Icon name={copied ? "check" : "copy"} size={16} />
    </button>
  );
}

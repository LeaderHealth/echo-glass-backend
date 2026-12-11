/**
 * One message: who sent it (in their role's color, the role in quiet words), the text with @mentions, links and
 * its Markdown formatting (bold, italics, lists, quotes, code: core chatBlocks; nothing in it is read as HTML),
 * photos, a linked job, the message it replies to, and reactions. Hovering (or tapping, on a phone)
 * shows what you can do with it: react, reply, reply in a thread, edit or delete your own, pin if you
 * manage the channel. A message with a thread says how many replies it has (ThreadSummary.tsx). A long
 * message folds after about fifteen lines, with Show more.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CHAT_MAX_CHARS, chatBlocks, chatPlainText, fromEditable, toEditable, type ChatBlock, type ChatInline, type Mentionable } from "@crewtavo/core/chat";
import { chatFileKind, chatMessageLink } from "@crewtavo/core/chatContent";
import { orderReactions } from "@crewtavo/core/chatEmoji";
import { BrandMark } from "@/components/shell/BrandMark";
import { Face } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { confirm } from "@/components/ui/Confirm";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Menu } from "@/components/ui/Menu";
import { api } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { addressLine } from "@/lib/format";
import { hasRole, useSession } from "@/lib/session";
import { replaceMessage, setReactions, type ChatMessage, type ChatReactionGroup, type JobCard } from "./data";
import { ThreadSummary } from "./ThreadSummary";
import { FileCards } from "./ChatFiles";
import { EmojiPicker } from "./EmojiPicker";
import { LinkCards } from "./LinkCards";
import { ReactionPills, toggledReactions } from "./Reactions";
import { useSavedMessage } from "./SavedPanel";
import { badgeStyle, roleColor, shortTime, timeLabel } from "./ui";
import { VoiceNote } from "./VoiceNote";
import { AddToJob } from "./AddToJob";
import { useRemindMe } from "./Reminders";
import s from "./chat.module.css";
import panels from "./panels.module.css";
import { browserOrSpanish, t } from "@/lib/i18n";

export const REACTION_ICONS: Record<string, IconName> = { thumbs_up: "thumbsUp", on_it: "onIt", seen: "eye" };

export interface MessageContext {
  me: string;
  myRoleKey: string;
  canManage: boolean;
  canPost: boolean;
  /** Names for <@id> and <@&role> in the text. */
  personName: (id: string) => string;
  role: (key: string) => { label: string; color: string } | null;
  /** Everyone and every role that can be mentioned, to turn names back into tokens after an edit. */
  mentionables: Mentionable[];
  jobs: Map<string, JobCard> | undefined;
  photos: Record<string, string>;
  onReply: (message: ChatMessage) => void;
  onPerson: (id: string) => void;
  onJumpTo: (id: string) => void;
  /** Open a message's thread (Threads.tsx); not given inside a thread, where threads don't nest. */
  onThread?: ((rootId: string) => void) | null;
  /** What shows under a message about who has read it (Seen.tsx), if anything. */
  seen?: ((message: ChatMessage) => ReactNode) | null;
  /** Its element's id before the message's: "message-" in a channel, another where the same message shows twice (a thread's panel). */
  idPrefix?: string;
}

type TextContext = Pick<MessageContext, "personName" | "role" | "onPerson">;

function Inline({ nodes, ctx }: { nodes: ChatInline[]; ctx: TextContext }) {
  return (
    <>
      {nodes.map((n, i) => {
        switch (n.kind) {
          case "text":
            return <Fragment key={i}>{n.text}</Fragment>;
          case "everyone":
            return <span key={i} className={s.mention} data-role="">{t("@everyone")}</span>;
          case "role": {
            const role = ctx.role(n.key);
            return <span key={i} className={s.mention} data-role="" style={role ? badgeStyle(role.color) : undefined}>@{role?.label ?? t("role")}</span>;
          }
          case "user":
            return <button key={i} type="button" className={s.mention} onClick={() => ctx.onPerson(n.id)}>@{ctx.personName(n.id)}</button>;
          case "bold":
            return <strong key={i}><Inline nodes={n.children} ctx={ctx} /></strong>;
          case "italic":
            return <em key={i}><Inline nodes={n.children} ctx={ctx} /></em>;
          case "strike":
            return <s key={i}><Inline nodes={n.children} ctx={ctx} /></s>;
          case "code":
            return <code key={i} className={s.code}>{n.text}</code>;
          case "link":
            return <a key={i} href={n.href} target="_blank" rel="noreferrer noopener"><Inline nodes={n.children} ctx={ctx} /></a>;
        }
      })}
    </>
  );
}

function Lines({ lines, ctx }: { lines: ChatInline[][]; ctx: TextContext }) {
  return <>{lines.map((line, i) => <Fragment key={i}>{i > 0 && <br />}<Inline nodes={line} ctx={ctx} /></Fragment>)}</>;
}

function Block({ block, ctx, after }: { block: ChatBlock; ctx: TextContext; after?: ReactNode }) {
  switch (block.kind) {
    case "paragraph":
      return <p className={s.para}><Lines lines={block.lines} ctx={ctx} />{after}</p>;
    case "heading":
      return <p className={s.heading}><Inline nodes={block.children} ctx={ctx} />{after}</p>;
    case "quote":
      return <blockquote className={s.quote}><Blocks blocks={block.blocks} ctx={ctx} after={after} /></blockquote>;
    case "code":
      return <><pre className={s.pre}><code>{block.text}</code></pre>{after}</>;
    case "list": {
      const items = block.items.map((item, i) => <li key={i}><Inline nodes={item} ctx={ctx} />{i === block.items.length - 1 && after}</li>);
      return block.ordered ? <ol className={s.list} start={block.start === 1 ? undefined : block.start}>{items}</ol> : <ul className={s.list}>{items}</ul>;
    }
  }
}

function Blocks({ blocks, ctx, after }: { blocks: ChatBlock[]; ctx: TextContext; after?: ReactNode }) {
  return <>{blocks.map((b, i) => <Block key={i} block={b} ctx={ctx} after={i === blocks.length - 1 ? after : undefined} />)}</>;
}

/** A message's text as it's shown. `after`: what follows its last words on their line ("(edited)"). */
export function MessageText({ body, ctx, after }: { body: string; ctx: TextContext; after?: ReactNode }) {
  const blocks = useMemo(() => chatBlocks(body), [body]);
  return <Blocks blocks={blocks} ctx={ctx} after={after} />;
}

const coarse = () => window.matchMedia("(pointer: coarse)").matches;

/** How tall a message's text shows before it folds: about fifteen lines. */
const FOLD_AT = 320;

/** The box a message scrolls in: the conversation, or a thread. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if (overflow === "auto" || overflow === "scroll") return p;
  }
  return null;
}

/**
 * A long message's text, folded to FOLD_AT with its last lines fading, and Show more to read the
 * rest (Show less folds it again). One only a little taller isn't folded: it shows whole.
 */
function Folding({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const id = useId();
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  /** Where the text's top was when Show more was pressed. */
  const anchor = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    const text = words.current;
    if (!el || !text) return;
    const measure = () => {
      const isLong = text.offsetHeight > FOLD_AT + 60;
      // Folded now, not a render later, so the conversation's own layout effects (a link to this
      // message scrolls it into view) already see it folded.
      const folded = isLong && !open;
      el.style.maxHeight = folded ? `${FOLD_AT}px` : "";
      el.classList.toggle(s.folded, folded);
      setLong(isLong);
      // Edited down to a few lines while open: nothing left to fold.
      if (!isLong && open) setOpen(false);
    };
    measure();
    // Narrower or wider, or edited, the words take more or fewer lines.
    const watch = new ResizeObserver(measure);
    watch.observe(text);
    return () => watch.disconnect();
  }, [open]);

  // Opened, the rest comes below where the text starts: the conversation sticks to its newest
  // message, so without this the start would go up off the screen instead.
  useLayoutEffect(() => {
    const el = box.current;
    if (!open || anchor.current === null || !el) return;
    const moved = el.getBoundingClientRect().top - anchor.current;
    anchor.current = null;
    if (Math.abs(moved) > 1) scrollerOf(el)?.scrollBy(0, moved);
  }, [open]);

  const folded = long && !open;
  return (
    <>
      <div ref={box} id={id} className={folded ? s.folded : undefined} style={folded ? { maxHeight: FOLD_AT } : undefined}>
        <div ref={words} className={s.body}>
          {children}
        </div>
      </div>
      {long && (
        <button
          type="button"
          className={s.more}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            const el = box.current;
            if (!open && el) anchor.current = el.getBoundingClientRect().top;
            setOpen(!open);
            // Folding again from far down a long message brings its start back into view.
            if (open) requestAnimationFrame(() => el?.scrollIntoView({ block: "nearest" }));
          }}
        >
          {open ? t("Show less") : t("Show more")}
        </button>
      )}
    </>
  );
}

export function MessageItem({ message, head, flash, ctx }: { message: ChatMessage; head: boolean; flash?: boolean; ctx: MessageContext }) {
  const session = useSession();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [toJob, setToJob] = useState(false);
  const remind = useRemindMe(message);
  const mine = message.author_id === ctx.me;
  const mentioned = message.mention_all || message.mention_users.includes(ctx.me) || message.mention_roles.includes(ctx.myRoleKey);
  const company = session.company.id;
  const author = message.author;
  const saved = useSavedMessage(message);

  // One that fails goes back to what showed before, and says so (the app's toast).
  const react = useMutation({
    mutationFn: (v: { kind: string; on: boolean }) => api.post<{ reactions: ChatReactionGroup[] }>(`/chat/messages/${message.id}/reactions`, v),
    onMutate: (v) => {
      // Kept now: by the time it fails, `message` is the changed one the screen shows.
      const before = message.reactions;
      setReactions(queryClient, company, message.channel_id, message.id, orderReactions(toggledReactions(before, v.kind, ctx.me, v.on)));
      return { before };
    },
    onSuccess: (res) => setReactions(queryClient, company, message.channel_id, message.id, res.reactions),
    onError: (_error, _v, context) => context && setReactions(queryClient, company, message.channel_id, message.id, context.before),
  });
  const edit = useMutation({
    meta: { inline: true },
    mutationFn: (body: string) => api.patch<{ message: ChatMessage }>(`/chat/messages/${message.id}`, { body }),
    onSuccess: (res) => {
      replaceMessage(queryClient, company, res.message);
      setEditing(null);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete<{ message: ChatMessage }>(`/chat/messages/${message.id}`),
    onSuccess: (res) => replaceMessage(queryClient, company, res.message),
  });
  const pin = useMutation({
    // From what was asked: the answer (or the live event before it) has already changed `message`.
    meta: { success: (_: unknown, pinned: boolean) => (pinned ? t("Message pinned") : t("Message unpinned")) },
    mutationFn: (pinned: boolean) => api.post<{ message: ChatMessage }>(`/chat/messages/${message.id}/pin`, { pinned }),
    onSuccess: (res) => replaceMessage(queryClient, company, res.message),
  });

  const nameFor = (p: { kind: "user"; id: string } | { kind: "role"; key: string } | { kind: "everyone" }) =>
    p.kind === "user" ? ctx.personName(p.id) : p.kind === "role" ? ctx.role(p.key)?.label ?? t("role") : t("everyone");
  const startEdit = () => setEditing(toEditable(message.body, nameFor));
  const saveEdit = () => {
    if (editing === null) return;
    const body = fromEditable(editing.trim(), ctx.mentionables);
    if (!body && !message.attachments.length && !message.job_id) return;
    if (body === message.body) return setEditing(null);
    edit.mutate(body);
  };
  const editKeys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") setEditing(null);
    // On a phone Return makes a new line, as it does in the box below: Save saves.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !coarse()) {
      e.preventDefault();
      saveEdit();
    }
  };
  const askDelete = async () => {
    if (await confirm({ title: t("Delete this message?"), body: mine ? t("It's removed for everyone.") : t("It's removed for everyone, and its author isn't told."), confirmLabel: t("Delete"), danger: true })) remove.mutate();
  };
  // A tap on a phone shows the tools; a tap on a link, button or photo does what it says instead.
  const tap = (e: MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    // Nor is a tap in what the message opened over itself (a file's viewer, who reacted, the emoji picker).
    if (!e.currentTarget.contains(target) || target.closest("a, button, textarea, input, dialog, [popover], [role='dialog']")) return;
    if (window.matchMedia("(hover: none)").matches) setMenu((m) => !m);
  };
  // Tools a tap showed go at a tap anywhere else (another message, the box, the thread's screen), so
  // two don't show at once and they aren't still up when you come back to the conversation.
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const away = (e: PointerEvent) => {
      if (!row.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [menu]);

  const job = message.job_id ? ctx.jobs?.get(message.job_id) : undefined;
  // Photos as pictures, voice notes, and every other file (a document) as a card.
  const photos = message.attachments.filter((a) => chatFileKind(a) === "photo");
  const voiceNotes = message.attachments.filter((a) => chatFileKind(a) === "audio");
  const documents = message.attachments.filter((a) => !photos.includes(a) && !voiceNotes.includes(a));
  const nameColor = author ? roleColor(author.color) : undefined;
  // Yours, shown as on in the picker: picking one again takes it back.
  const myReactions = message.reactions.filter((g) => g.users.includes(ctx.me)).map((g) => g.kind);

  return (
    <div
      ref={row}
      id={`${ctx.idPrefix ?? "message-"}${message.id}`}
      className={s.msg}
      data-head={head || undefined}
      data-mentioned={mentioned || undefined}
      data-flash={flash || undefined}
      data-menu={menu || undefined}
      onClick={tap}
    >
      {head ? (
        author ? (
          <button type="button" className={s.avatar} style={{ background: author.avatar_color || "var(--avatar)" }} onClick={() => ctx.onPerson(author.id)} aria-label={author.name}>
            <Face name={author.name} photo={author.avatar_url} />
          </button>
        ) : (
          <span className={s.avatar} style={{ background: "var(--fill-2)", cursor: "default" }} aria-hidden="true"><BrandMark size={20} /></span>
        )
      ) : (
        <span className={s.stamp} title={new Date(message.created_at).toLocaleString(browserOrSpanish())}>{shortTime(message.created_at)}</span>
      )}

      {saved.saved && !head && <span className={panels.savedMark} title={t("Saved for later")}><Icon name="bookmark" size={12} filled label={t("Saved for later")} /></span>}
      <div className={s.msgMain}>
        {message.thread_root && message.also_in_channel && ctx.onThread && (
          <button type="button" className={s.reply} onClick={() => ctx.onThread?.(message.thread_root!)}>
            <Icon name="messages" size={14} />
            <span>{t("Replied in a thread")}</span>
          </button>
        )}
        {message.reply && (
          <button type="button" className={s.reply} onClick={() => ctx.onJumpTo(message.reply!.id)}>
            <Icon name="reply" size={14} />
            <strong>{message.reply.author}</strong>
            <span>{message.reply.deleted ? t("Deleted message") : chatPlainText(message.reply.body, nameFor) || t("Photo")}</span>
          </button>
        )}
        {head && (
          <div className={s.msgHead}>
            {author ? (
              <button type="button" className={s.name} style={{ color: nameColor }} onClick={() => ctx.onPerson(author.id)}>{author.name}</button>
            ) : (
              <span className={s.name} style={{ cursor: "default" }}>Echo Glass</span>
            )}
            <span className={s.role}>{author ? author.role_label : t("App")}</span>
            <time className={s.time} dateTime={message.created_at} title={new Date(message.created_at).toLocaleString(browserOrSpanish())}>{timeLabel(message.created_at)}</time>
            {message.pinned_at && <span className={s.time} title={t("Pinned")}><Icon name="pushpin" size={11} />{t("Pinned")}</span>}
            {saved.saved && <span className={s.time} title={t("Saved for later")}><Icon name="bookmark" size={11} filled />{t("Saved")}</span>}
          </div>
        )}

        {editing !== null ? (
          <div className={s.editBox}>
            <textarea className="textarea" value={editing} autoFocus onChange={(e) => setEditing(e.target.value)} onKeyDown={editKeys} aria-label={t("Edit message")} maxLength={CHAT_MAX_CHARS} />
            <div className="row" style={{ marginTop: 6, gap: 6, alignItems: "center" }}>
              <Button size="sm" variant="primary" loading={edit.isPending} onClick={saveEdit}>{t("Save")}</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>{t("Cancel")}</Button>
              {!coarse() && <span className={s.editHint}>{t("Enter to save, Esc to cancel")}</span>}
            </div>
            {edit.error && <div className="field-error">{(edit.error as Error).message}</div>}
          </div>
        ) : (
          message.body && (
            <Folding>
              <MessageText
                body={message.body}
                ctx={ctx}
                after={message.edited_at && <span className={s.edited} title={t("Edited {when}", { when: new Date(message.edited_at).toLocaleString(browserOrSpanish()) })}>{t("(edited)")}</span>}
              />
            </Folding>
          )
        )}

        {photos.length > 0 && (
          <div className={s.photos}>
            {photos.map((a) =>
              ctx.photos[a.path] ? (
                <a key={a.path} className={s.photo} href={ctx.photos[a.path]} target="_blank" rel="noreferrer">
                  <img src={ctx.photos[a.path]} alt={a.name || t("Photo")} loading="lazy" />
                </a>
              ) : (
                <span key={a.path} className={`${s.photo} ${s.photoMissing}`}>{t("Photo")}</span>
              ),
            )}
          </div>
        )}
        {voiceNotes.map((a) => <VoiceNote key={a.path} attachment={a} url={ctx.photos[a.path]} />)}
        <FileCards files={documents} />

        {message.job_id && (
          job ? (
            <Link className={s.jobCard} to={`/jobs/${job.id}`}>
              <strong>{job.number ? `${t("Job #{number}", { number: job.number })} · ` : ""}{job.title}</strong>
              {[job.client?.display_name, job.property ? addressLine(job.property) : null].filter(Boolean).join(" · ")}
            </Link>
          ) : (
            <span className={s.jobCard}>{t("A job you can't open")}</span>
          )
        )}
        {editing === null && message.body && <LinkCards message={message} />}

        <ReactionPills reactions={message.reactions} me={ctx.me} personName={ctx.personName} onToggle={(kind, on) => react.mutate({ kind, on })} />

        {message.thread && ctx.onThread && <ThreadSummary thread={message.thread} onOpen={() => ctx.onThread?.(message.id)} />}
        {ctx.seen?.(message)}
      </div>

      {/* Dialogs opened from the menu: a tap inside one isn't a tap on the message. */}
      <div style={{ display: "contents" }} onClick={(e) => e.stopPropagation()}>
        {toJob && <AddToJob message={message} onClose={() => setToJob(false)} />}
        {remind.dialog}
      </div>
      {editing === null && (
        <div className={s.tools}>
          <EmojiPicker label={t("React")} quick mine={myReactions} triggerClassName={`icon-btn ${s.icon}`} trigger={<Icon name="react" size={16} />} onPick={(kind) => react.mutate({ kind, on: !myReactions.includes(kind) })} />
          {ctx.canPost && (
            <button type="button" className={`icon-btn ${s.icon}`} aria-label={t("Reply")} title={t("Reply")} onClick={() => ctx.onReply(message)}>
              <Icon name="reply" size={16} />
            </button>
          )}
          <Menu
            label={t("More")}
            title={author?.name ?? "Echo Glass"}
            align="end"
            triggerClassName={`icon-btn ${s.icon}`}
            trigger={<Icon name="more" size={16} />}
            items={[
              { label: t("Reply in thread"), icon: "messages", kbd: "T", onSelect: () => ctx.onThread?.(message.id), hidden: !ctx.onThread || Boolean(message.thread_root) },
              { label: t("Edit"), icon: "edit", kbd: "E", onSelect: startEdit, hidden: !mine || !ctx.canPost },
              { label: message.pinned_at ? t("Unpin") : t("Pin to the channel"), icon: message.pinned_at ? "unpin" : "pushpin", kbd: "P", onSelect: () => pin.mutate(!message.pinned_at), hidden: !ctx.canManage },
              { label: t("Copy text"), icon: "copy", kbd: "C", onSelect: () => copyText(toEditable(message.body, nameFor), "Copied"), hidden: !message.body },
              remind.entry,
              // The people who may change jobs (the API and the database decide again).
              { label: t("Add to a job"), icon: "job", kbd: "J", onSelect: () => setToJob(true), hidden: !hasRole(session, "admin", "office", "estimator") },
              { label: t("Copy link"), icon: "link", kbd: "L", onSelect: () => copyText(chatMessageLink(window.location.origin, message.channel_id, message.id), t("Link copied")) },
              { label: saved.saved ? t("Remove from saved") : t("Save for later"), icon: "bookmark", kbd: "S", onSelect: saved.toggle },
              { separator: true },
              { label: t("Delete"), icon: "trash", danger: true, onSelect: askDelete, hidden: !(mine || ctx.canManage) },
            ]}
          />
        </div>
      )}
    </div>
  );
}

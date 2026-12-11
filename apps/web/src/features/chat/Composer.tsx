/**
 * Writing a message: text with @mentions picked from a list as you type, up to six photos and
 * documents (PDF, Word, Excel, PowerPoint, text, CSV: taken, chosen, pasted or dropped on the box;
 * photos shrunk before they upload), a job to link, and a reply. The
 * text can be formatted with Markdown (**bold**, _italics_, lists…; Ctrl+B and Ctrl+I mark a word), and
 * formatting copied from elsewhere pastes in as Markdown (pasteMarkdown.ts). A message holds up to
 * 20,000 characters. Enter sends on a computer and Shift+Enter starts a new line; on a phone the send
 * button sends. A half-written message waits for you
 * when you come back to the channel. In a thread (Threads.tsx) it replies there, and can also send
 * the reply to the channel.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { CHAT_MAX_CHARS, fromEditable, matchMentions, type Mentionable } from "@crewtavo/core/chat";
import { CHAT_DOCUMENT_ACCEPT, CHAT_MAX_FILES, chatDocumentType, chatFileKind } from "@crewtavo/core/chatContent";
import { Icon } from "@/components/ui/Icon";
import { Menu } from "@/components/ui/Menu";
import { RefusedForSpace, useStorageFull } from "@/features/settings/storage";
import { api } from "@/lib/api";
import { uploadOnce } from "@/lib/files";
import { useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { DOCUMENT_ICONS } from "./ChatFiles";
import { addMessage, useTyping, type ChatChannel, type ChatMessage } from "./data";
import { draftKey as chatDraftKey, getDraft, hasDraft, keepDraft } from "./drafts";
import { JobPicker, type JobPick } from "./JobPicker";
import { StatusChip, type ChatStatus } from "./Status";
import { laterLabel, scheduledKey, ScheduledBar, SendLaterMenu, SendLaterSheet, useLongPress } from "./Schedule";
import { noSignal, prepareChatFile, sendChatMessage, type WaitingFile } from "./outbox";
import { Avatar, channelLabel, roleColor } from "./ui";
import { useStopWhenHidden, useTouch, useVoiceRecorder } from "./voice";
import { MicButton, VoiceRecorder, type VoicePreview } from "./VoiceRecorder";
import { pastedMarkdown } from "./pasteMarkdown";
import s from "./chat.module.css";
import th from "./threads.module.css";
import { EmojiPicker } from "./EmojiPicker";
import f from "./chatFiles.module.css";
import { t, T } from "@/lib/i18n";

export interface MentionOption extends Mentionable {
  kind: "user" | "role" | "everyone";
  color?: string | null;
  avatar?: string | null;
  photo?: string | null;
  hint?: string;
  /** A person's status, beside their name (Status.tsx). */
  status?: ChatStatus;
}

interface Upload {
  id: string;
  name: string;
  /** A photo's picture while it uploads; a document has its icon instead. */
  preview: string | null;
  /** waiting: no signal to store it; it goes with the message, which waits on the phone (outbox.ts). */
  status: "uploading" | "done" | "error" | "waiting";
  path?: string;
  body?: Blob;
  type?: string;
  size?: number;
}

type OutgoingPayload = { body: string; attachments: WaitingFile[]; job_id: string | null; reply_to: string | null; thread_root: string | null; also_in_channel: boolean };
/** What a refused send puts back in the box. */
type Restore = { key: string; text: string; picked: MentionOption[]; uploads: Upload[]; job: JobPick | null };

const MAX_FILES = CHAT_MAX_FILES;
const coarse = () => window.matchMedia("(pointer: coarse)").matches;
const isPhoto = (f: File) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name);
/** A document a message can carry, by its name's ending (core chatFileKind, as the database allows). */
const isDocument = (f: File) => !isPhoto(f) && chatFileKind({ name: f.name }) === "document";

/** A pasted picture has no name of its own ("image.png"): call it what it is. */
function pastedName(file: File, n: number): File {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
  const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
  return new File([file], `${t("Pasted image")}${n ? ` ${n + 1}` : ""}.${ext}`, { type: file.type, lastModified: file.lastModified });
}

export function Composer({
  channel,
  options,
  replyTo,
  onCancelReply,
  focusKey,
  insert,
  onInserted,
  thread,
}: {
  channel: ChatChannel;
  options: MentionOption[];
  replyTo: ChatMessage | null;
  onCancelReply: () => void;
  /** Changes when something asks for the box (Reply, Mention): focus it then. */
  focusKey: string;
  /** A mention to add at the end of what's typed (Mention, from someone's profile). */
  insert?: { option: MentionOption; nonce: number } | null;
  /** The mention is in: the page lets it go, so a box opened later (the next thread's) doesn't take it too. */
  onInserted?: () => void;
  /** Replying in this message's thread, rather than to the channel. */
  thread?: { root: string } | null;
}) {
  const session = useSession();
  const queryClient = useQueryClient();
  const storageFull = useStorageFull();
  // A thread's half-written reply is kept apart from the channel's, and each person's apart (drafts.ts).
  const draftKey = chatDraftKey(session.userId, session.company.id, thread ? `thread:${thread.root}` : channel.id);
  const saved = getDraft(draftKey);
  const [text, setText] = useState(saved?.text ?? "");
  const [picked, setPicked] = useState<MentionOption[]>(saved?.picked ?? []);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [job, setJob] = useState<JobPick | null>(null);
  const [pickingJob, setPickingJob] = useState(false);
  const [suggest, setSuggest] = useState<{ query: string; start: number; index: number } | null>(null);
  const [dropping, setDropping] = useState(false);
  const [alsoSend, setAlsoSend] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const documents = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);
  /** Where the caret goes once the text just set is in the box (Ctrl+B, Ctrl+I), before the next key lands. */
  const caret = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    if (!caret.current || !input.current) return;
    input.current.setSelectionRange(...caret.current);
    caret.current = null;
  }, [text]);

  // Another channel: keep this one's draft, bring back that one's.
  useEffect(() => {
    const draft = getDraft(draftKey);
    setText(draft?.text ?? "");
    setPicked(draft?.picked ?? []);
    setUploads([]);
    setJob(null);
    setSuggest(null);
    setAlsoSend(false);
  }, [draftKey]);
  useEffect(() => keepDraft(draftKey, { text, picked }), [draftKey, text, picked]);
  useEffect(() => {
    if (focusKey && input.current) {
      input.current.focus();
      const end = input.current.value.length;
      input.current.setSelectionRange(end, end);
    }
  }, [focusKey]);
  // Each mention goes in once, however often this runs before the page lets it go.
  const inserted = useRef<number | null>(null);
  useEffect(() => {
    if (!insert || inserted.current === insert.nonce) return;
    inserted.current = insert.nonce;
    const { option } = insert;
    setText((t) => `${t}${t && !/\s$/.test(t) ? " " : ""}@${option.label} `);
    setPicked((list) => [...list.filter((p) => p.token !== option.token), option]);
    onInserted?.();
  }, [insert, onInserted]);
  // Grow with what's typed, up to a few lines.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    el.style.overflowY = el.scrollHeight > 200 ? "auto" : "hidden";
  }, [text]);

  const matches = useMemo(() => (suggest ? matchMentions(options, suggest.query) : []), [options, suggest]);

  // The box as it is now, for a send that comes back refused after the screen moved on.
  const now = useRef({ key: draftKey, text, mounted: true });
  now.current.key = draftKey;
  now.current.text = text;
  useEffect(() => {
    now.current.mounted = true;
    return () => void (now.current.mounted = false);
  }, []);

  // Sent now, or kept on the phone until there's signal (outbox.ts). The box empties as the message
  // is handed over, so leaving the conversation meanwhile can't bring it back to be sent twice; one
  // the server refuses comes back to the box (or to its draft), with why. The callbacks are the
  // mutation's own, so they run after leaving too.
  const send = useMutation({
    mutationFn: ({ payload }: { payload: OutgoingPayload; restore: Restore }) =>
      sendChatMessage({ ...payload, userId: session.userId, companyId: session.company.id, channelId: channel.id }),
    onSuccess: (message, { restore }) => {
      if (message) addMessage(queryClient, session.company.id, message);
      restore.uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview));
    },
    onError: (_error, { restore }) => {
      if (!hasDraft(restore.key)) keepDraft(restore.key, { text: restore.text, picked: restore.picked });
      if (now.current.mounted && now.current.key === restore.key && !now.current.text.trim()) {
        setText(restore.text);
        setPicked(restore.picked);
        setUploads(restore.uploads);
        setJob(restore.job);
      }
    },
  });
  // A voice note: recorded here (voice.ts), then sent on its own, stored in the channel's folder as it goes.
  const voice = useVoiceRecorder();
  const touch = useTouch();
  const box = useRef<HTMLDivElement>(null);
  const mic = useRef<HTMLButtonElement>(null);
  useStopWhenHidden(box, voice);
  // The recorder closed: focus back where the recording began (the box on a computer, the microphone on a phone).
  const phase = voice.recording.phase;
  const recordedBefore = useRef(false);
  useEffect(() => {
    if (phase !== "idle") recordedBefore.current = true;
    else if (recordedBefore.current) {
      recordedBefore.current = false;
      (touch ? mic.current : input.current)?.focus();
    }
  }, [phase, touch]);
  const sendVoice = useMutation({
    mutationFn: (note: VoicePreview) => {
      const path = `${session.company.id}/chat/${channel.id}/${crypto.randomUUID()}.${note.ext}`;
      // The stored file's name, the same for everyone; a message shows it in their own words.
      const file: WaitingFile = { path, name: "Voice note", type: note.type, size: note.blob.size, duration: note.seconds, body: note.blob, ...(note.words && { words: note.words.slice(0, 5000) }) }; // i18n-ignore: stored
      return sendChatMessage({ body: "", attachments: [file], job_id: null, reply_to: replyTo?.id ?? null, thread_root: thread?.root ?? null, also_in_channel: Boolean(thread) && alsoSend, userId: session.userId, companyId: session.company.id, channelId: channel.id });
    },
    onSuccess: (message) => {
      if (message) addMessage(queryClient, session.company.id, message);
      voice.done();
      onCancelReply();
    },
  });

  const ready = uploads.every((u) => u.status !== "uploading");
  const photos = uploads.filter((u) => (u.status === "done" || u.status === "waiting") && u.path);
  const canSend = ready && (text.trim().length > 0 || photos.length > 0 || Boolean(job));

  const submit = () => {
    if (!canSend) return;
    const body = fromEditable(text.trim(), picked);
    const attachments: WaitingFile[] = photos.map((u) => ({ path: u.path!, name: u.name, ...(u.type && { type: u.type }), ...(u.size && { size: u.size }), ...(u.status === "waiting" && { body: u.body }) }));
    const payload = { body, attachments, job_id: job?.id ?? null, reply_to: replyTo?.id ?? null, thread_root: thread?.root ?? null, also_in_channel: Boolean(thread) && alsoSend };
    const restore: Restore = { key: draftKey, text, picked, uploads, job };
    cleared(false);
    send.mutate({ payload, restore });
  };
  /** Sent, waiting for signal, or scheduled: the box is empty again. `revoke`: its photos' previews can go (not while a send may hand them back). */
  const cleared = (revoke = true) => {
    setText("");
    setPicked([]);
    if (revoke) uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview));
    setUploads([]);
    setJob(null);
    onCancelReply();
    setAlsoSend(false);
    keepDraft(draftKey, null);
  };

  // Send later (Schedule.tsx): the chevron beside Send on a computer, a long press on Send on a phone.
  const later = useMutation({
    meta: { inline: true },
    mutationFn: (at: Date) => {
      if (uploads.some((u) => u.status === "waiting")) throw new Error(t("A photo hasn't gone up yet. Schedule the message once there's signal."));
      return api.post(`/chat/channels/${channel.id}/scheduled`, {
        body: fromEditable(text.trim(), picked),
        attachments: photos.map((u) => ({ path: u.path!, name: u.name, ...(u.type && { type: u.type }), ...(u.size && { size: u.size }) })),
        job_id: job?.id ?? null,
        reply_to: replyTo?.id ?? null,
        send_at: at.toISOString(),
      });
    },
    onSuccess: (_r, at) => {
      cleared(true);
      toast.success(t("Scheduled for {when}", { when: laterLabel(at.toISOString(), session.company.timezone) }));
      void queryClient.invalidateQueries({ queryKey: scheduledKey(session.company.id) });
    },
  });
  const [laterSheet, setLaterSheet] = useState(false);
  const press = useLongPress(() => canSend && setLaterSheet(true));

  /** Is the caret just after "@something"? Then offer people and roles that match it. */
  const lookForMention = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,30}(?: [^\s@]{0,30})?)$/.exec(before);
    if (!m) return setSuggest(null);
    const query = m[2];
    if (query.includes(" ") && !matchMentions(options, query).length) return setSuggest(null);
    setSuggest((current) => ({ query, start: caret - query.length - 1, index: current?.query === query ? current.index : 0 }));
  };

  const choose = (option: MentionOption) => {
    if (!suggest || !input.current) return;
    const caret = input.current.selectionStart ?? text.length;
    const added = option.kind === "everyone" ? "@everyone " : `@${option.label} `;
    const next = text.slice(0, suggest.start) + added + text.slice(caret);
    setText(next);
    if (option.kind !== "everyone") setPicked((list) => [...list.filter((p) => p.token !== option.token), option]);
    setSuggest(null);
    requestAnimationFrame(() => {
      const at = suggest.start + added.length;
      input.current?.focus();
      input.current?.setSelectionRange(at, at);
    });
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    lookForMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
    send.reset();
    const now = Date.now();
    // Typing in a thread isn't shown in the channel.
    if (!thread && e.target.value.trim() && now - lastTyping.current > 3_000) {
      lastTyping.current = now;
      api.post(`/chat/channels/${channel.id}/typing`).catch(() => undefined);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setSuggest({ ...suggest, index: (suggest.index + step + matches.length) % matches.length });
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        choose(matches[suggest.index] ?? matches[0]);
        return;
      }
      // Shift+Enter starts a new line, as it does anywhere else, and the list goes.
      if (e.key === "Enter") setSuggest(null);
      if (e.key === "Escape") {
        e.preventDefault();
        setSuggest(null);
        return;
      }
    }
    const mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
    if (mod && (e.key === "b" || e.key === "i")) {
      e.preventDefault();
      wrap(e.key === "b" ? "**" : "_");
      return;
    }
    if (e.key === "Escape" && replyTo) {
      onCancelReply();
      return;
    }
    // A new line at the very start makes room above the words. The box grows upward, so they stay
    // where they are on the screen; the cursor waits on the new first line, ready to type there.
    const el = e.currentTarget;
    const newLine = e.key === "Enter" && !e.nativeEvent.isComposing && !e.altKey && !e.ctrlKey && !e.metaKey && (e.shiftKey || coarse());
    if (newLine && text && el.selectionStart === 0 && el.selectionEnd === 0) {
      e.preventDefault();
      typeIn("\n");
      caret.current = [0, 0];
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !coarse()) {
      e.preventDefault();
      submit();
    }
  };

  /** Ctrl+B, Ctrl+I: the selected words between Markdown's marks, or the marks with the caret between them. */
  const wrap = (mark: string) => {
    const el = input.current;
    if (!el) return;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? start;
    const words = text.slice(start, end);
    const marked = words.startsWith(mark) && words.endsWith(mark) && words.length >= mark.length * 2;
    const middle = marked ? words.slice(mark.length, words.length - mark.length) : `${mark}${words}${mark}`;
    caret.current = words ? [start, start + middle.length] : [start + mark.length, start + mark.length];
    setText(text.slice(0, start) + middle + text.slice(end));
  };

  /**
   * Words put in where the cursor is (in place of what's selected) as if typed, so Undo takes them
   * back; by hand where the browser won't.
   */
  const typeIn = (words: string) => {
    const el = input.current;
    if (!el) return;
    el.focus();
    if (document.execCommand("insertText", false, words)) return;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? start;
    const fits = words.slice(0, Math.max(0, CHAT_MAX_CHARS - text.length + (end - start)));
    caret.current = [start + fits.length, start + fits.length];
    setText(text.slice(0, start) + fits + text.slice(end));
  };

  /** An emoji from the picker, where the cursor is (in place of what's selected). */
  const insertEmoji = (emoji: string) => {
    const el = input.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? start;
    caret.current = [start + emoji.length, start + emoji.length];
    setText(text.slice(0, start) + emoji + text.slice(end));
    el?.focus();
  };

  /** Photos and documents, from the pickers, a paste or a drop. Anything else is said no to, by name. */
  const addFiles = (list: FileList | File[] | null) => {
    const given = [...(list ?? [])];
    const all = given.filter((file) => isPhoto(file) || isDocument(file));
    const chosen = all.slice(0, Math.max(0, MAX_FILES - uploads.length));
    for (const picker of [files, camera, documents]) if (picker.current) picker.current.value = "";
    const other = given.find((file) => !all.includes(file));
    if (other) toast.warning(t("{name} can't go in a message. Send photos, or PDF, Word, Excel, PowerPoint, text or CSV files.", { name: other.name }));
    if (all.length > chosen.length) toast.warning(t("A message takes up to {count} photos and files.", { count: MAX_FILES }));
    // Files turned away for space are told about once, together, with why and who can make room.
    const refused = new RefusedForSpace();
    const sent = chosen.map(async (file) => {
      const id = crypto.randomUUID();
      const photo = isPhoto(file);
      setUploads((u) => [...u, { id, name: file.name, preview: photo ? URL.createObjectURL(file) : null, status: "uploading", size: file.size }]);
      // To a path chosen first, so a file with no signal now goes up once, with its message, later.
      let ready: Awaited<ReturnType<typeof prepareChatFile>>;
      try {
        ready = await prepareChatFile(session.company.id, channel.id, file);
      } catch (error) {
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, status: "error" } : x)));
        toast.error((error as Error).message);
        return;
      }
      setUploads((u) => u.map((x) => (x.id === id ? { ...x, path: ready.path, type: ready.type, size: ready.body.size } : x)));
      return uploadOnce(ready.path, ready.body).then(
        () => setUploads((u) => u.map((x) => (x.id === id ? { ...x, status: "done" } : x))),
        (error: unknown) => {
          setUploads((u) => u.map((x) => (x.id === id ? (noSignal(error) ? { ...x, status: "waiting", body: ready.body } : { ...x, status: "error" }) : x)));
          refused.add(error, file.name, file.size);
        },
      );
    });
    void Promise.all(sent).then(() => {
      if (refused.first) storageFull(refused.first, refused.title());
    });
  };

  // A screenshot or a copied photo pastes in as a photo. Copied text that brings a picture of itself
  // along (Word, a spreadsheet) still pastes as text. A copied document (a PDF from the computer's
  // files, which brings its name as text) pastes in as the document. Copied text with formatting
  // (a web page, an AI chat's answer, Google Docs, Word, Apple Notes) pastes in as Markdown.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = e.clipboardData;
    const pasted = [...data.items].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter((f): f is File => Boolean(f));
    const docs = pasted.filter(isDocument);
    const plain = data.getData("text/plain");
    const pictures = plain.trim() ? [] : pasted.filter(isPhoto);
    if (docs.length || pictures.length) {
      e.preventDefault();
      addFiles([...pictures.map(pastedName), ...docs]);
      return;
    }
    const html = data.getData("text/html");
    const markdown = html ? pastedMarkdown(new DOMParser().parseFromString(html, "text/html").body, plain) : null;
    if (!markdown) return;
    e.preventDefault();
    typeIn(markdown);
  };
  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");
  const onDragOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setDropping(false);
    addFiles([...e.dataTransfer.files]);
  };

  if (!channel.can_post) {
    return (
      <div className={s.foot}>
        <div className={s.readOnly} role="note">
          <Icon name={channel.archived ? "archive" : "lock"} size={16} />
          {channel.archived
            ? t("This channel is archived. You can read it, but nobody can post in it.")
            : channel.kind === "announcement"
              ? t("Owners, admins and the office post here. You can read and react.")
              : channel.kind === "direct"
                ? t("Nobody else in this conversation is on the team any more, so it can't take new messages.")
                : t("Your role can read this channel but not post in it.")}
        </div>
      </div>
    );
  }

  const placeholder = thread ? t("Reply…") : t("Message {channel}", { channel: channelLabel(channel) });
  return (
    <div ref={box} className={s.foot}>
      {!thread && <ScheduledBar channelId={channel.id} options={options} />}
      <div
        className={s.composer}
        data-dropping={dropping || undefined}
        onDragOver={onDragOver}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
        onDrop={onDrop}
      >
        {!thread && <TypingLine channelId={channel.id} />}
        {suggest && matches.length > 0 && (
          <div className={s.suggest} role="listbox" aria-label={t("People and roles to mention")}>
            <div className={s.suggestHead}>{t("Mention")}</div>
            {matches.map((o, i) => (
              <button
                key={o.token}
                type="button"
                role="option"
                aria-selected={i === suggest.index}
                className={s.suggestItem}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(o)}
              >
                {o.kind === "user" ? <Avatar name={o.label} color={o.avatar} photo={o.photo} size={22} /> : <Icon name={o.kind === "everyone" ? "users" : "mention"} size={16} />}
                <span style={{ fontWeight: 600, color: o.kind === "role" ? roleColor(o.color) : undefined }}>{o.kind === "everyone" ? t("@everyone") : o.label}</span>
                <StatusChip status={o.status} />
                {o.hint && <small>{o.hint}</small>}
              </button>
            ))}
          </div>
        )}
        {replyTo && (
          <div className={s.bar}>
            <Icon name="reply" size={14} />
            <span className="grow"><T text="Replying to <b>{name}</b>" b={(s) => <strong>{s}</strong>} name={replyTo.author?.name ?? "Echo Glass"} /></span>
            <button type="button" className="icon-btn" aria-label={t("Cancel reply")} onClick={onCancelReply}><Icon name="x" size={14} /></button>
          </div>
        )}
        {(uploads.length > 0 || job) && (
          <div className={s.chips}>
            {uploads.map((u) => (
              <span key={u.id} className={s.chip} title={u.status === "error" ? t("Couldn't upload this file") : u.name}>
                {u.preview ? <img src={u.preview} alt="" /> : <span className={f.chipIcon}><Icon name={DOCUMENT_ICONS[chatDocumentType({ name: u.name })]} size={18} /></span>}
                <span>{u.status === "uploading" ? t("Uploading…") : u.status === "error" ? t("Didn't upload") : u.status === "waiting" ? t("Goes when there's signal") : u.name}</span>
                <button type="button" className="icon-btn" aria-label={t("Remove {tag}", { tag: u.name })} onClick={() => setUploads((list) => list.filter((x) => x.id !== u.id))}><Icon name="x" size={14} /></button>
              </span>
            ))}
            {job && (
              <span className={s.chip}>
                <span className={s.jobIcon}><Icon name="job" size={15} /></span>
                <span>{job.number ? `${t("Job #{number}", { number: job.number })} · ` : ""}{job.title}</span>
                <button type="button" className="icon-btn" aria-label={t("Remove the job")} onClick={() => setJob(null)}><Icon name="x" size={14} /></button>
              </span>
            )}
          </div>
        )}
        {voice.recording.phase !== "idle" ? (
          <VoiceRecorder recorder={voice} onSend={(note) => sendVoice.mutate(note)} sending={sendVoice.isPending} />
        ) : (
        <div className={s.composerRow}>
          <Menu
            label={t("Add photos or files")}
            title={t("Add photos or files")}
            align="start"
            triggerClassName={s.composerBtn}
            trigger={<Icon name="plus" size={17} />}
            items={[
              // On a computer the camera button would open the same file chooser as photos.
              { label: t("Take a photo"), icon: "camera", onSelect: () => camera.current?.click(), hidden: !coarse(), disabled: uploads.length >= MAX_FILES },
              { label: t("Choose photos"), icon: "image", onSelect: () => files.current?.click(), disabled: uploads.length >= MAX_FILES },
              { label: t("Choose a file"), icon: "paperclip", description: t("PDF, Word, Excel, PowerPoint, text or CSV, up to 15 MB"), onSelect: () => documents.current?.click(), disabled: uploads.length >= MAX_FILES },
            ]}
          />
          {!touch && <MicButton buttonRef={mic} onClick={() => void voice.start()} />}
          <input ref={files} type="file" accept="image/*,.heic,.heif" multiple hidden onChange={(e) => addFiles(e.target.files)} />
          <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => addFiles(e.target.files)} />
          <input ref={documents} type="file" accept={CHAT_DOCUMENT_ACCEPT} multiple hidden onChange={(e) => addFiles(e.target.files)} />
          <textarea
            ref={input}
            className={s.composerInput}
            rows={1}
            value={text}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onClick={(e) => lookForMention(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
            onBlur={() => setTimeout(() => setSuggest(null), 150)}
            maxLength={CHAT_MAX_CHARS}
          />
          {/* On a phone, the keyboard has its own emoji. */}
          <EmojiPicker label={t("Add an emoji")} triggerClassName={`${s.composerBtn} hide-mobile`} trigger={<Icon name="react" size={17} />} onPick={insertEmoji} />
          {/* In a thread's narrow panel, the icon alone, so the words have room. */}
          <button type="button" className={`btn btn-sm ${thread ? "btn-icon" : ""} ${s.jobBtn}`} aria-label={t("Link a job")} title={t("Link a job")} onClick={() => setPickingJob(true)}>
            <Icon name="job" size={15} />{!thread && <span className={s.jobText}>{t("Link a job")}</span>}
          </button>
          {touch && !text.trim() && !uploads.length && !job ? (
            <MicButton round buttonRef={mic} onClick={() => void voice.start()} />
          ) : (
          <>
          <button
            type="button"
            className={`btn btn-sm btn-primary ${s.sendBtn}`}
            aria-label={t("Send")}
            aria-description={touch && !thread ? t("Hold to send later") : undefined}
            disabled={!canSend}
            {...(touch && !thread ? press.handlers : {})}
            onClick={() => (press.consume() ? undefined : submit())}
          >
            <span className={s.sendIcon} aria-hidden="true"><Icon name="arrowUp" size={19} /></span>
            <span className={s.sendText}>{t("Send")}</span>
          </button>
          {!touch && !thread && <SendLaterMenu disabled={!canSend || later.isPending} onPick={(at) => later.mutate(at)} />}
          </>
          )}
        </div>
        )}
      </div>
      {thread && (
        <label className={th.alsoSend}>
          <input type="checkbox" checked={alsoSend} onChange={(e) => setAlsoSend(e.target.checked)} />
          <span>{channel.kind === "direct" ? t("Also send to the conversation") : t("Also send to {channel}", { channel: channelLabel(channel) })}</span>
        </label>
      )}
      {(send.error || sendVoice.error || later.error) && <div className="field-error" style={{ margin: "6px 4px 0" }}>{((later.error ?? sendVoice.error ?? send.error) as Error).message}</div>}
      <SendLaterSheet open={laterSheet} onClose={() => setLaterSheet(false)} onPick={(at) => later.mutate(at)} />
      <JobPicker open={pickingJob} onClose={() => setPickingJob(false)} onPick={(j) => { setJob(j); setPickingJob(false); input.current?.focus(); }} />
    </div>
  );
}

function TypingLine({ channelId }: { channelId: string }) {
  const session = useSession();
  const names = useTypingNames(channelId, session.userId);
  const text = names.length === 0 ? "" : names.length === 1 ? t("{name} is typing…", { name: names[0] }) : names.length === 2 ? t("{first} and {second} are typing…", { first: names[0], second: names[1] }) : t("Several people are typing…");
  return (
    <div className={s.typing} aria-live="polite">
      {text && (
        <>
          <span className={s.dots} aria-hidden="true"><i /><i /><i /></span>
          <span>{text}</span>
        </>
      )}
    </div>
  );
}

function useTypingNames(channelId: string, me: string) {
  const names = useTyping(channelId, me);
  // Re-check every few seconds so a name goes once they stop.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!names.length) return;
    const timer = setInterval(() => tick((n) => n + 1), 2_000);
    return () => clearInterval(timer);
  }, [names.length]);
  return names;
}

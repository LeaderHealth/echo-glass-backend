/**
 * Crewtavo's own AI chat (services/assistantChat.ts). People read their chats straight from the
 * database (each sees only their own); asking, asking again, OKing changes and choosing which try
 * of an answer to carry on from come here, and an answer streams back as server-sent events while
 * it's written (core assistantChat.ts ChatEvent).
 */
import { ADMINS, aiLimitFor, ASSISTANT_AREAS, type AiLimit, type Role } from "@crewtavo/core";
import { CHAT_FILE_BYTES, CHAT_FILES_MOST, CHAT_LEVELS, CHAT_THINKING, chatFileKind, modelTakes, TAVO_NOTES_CHARS, type ChatAccess, type ChatEvent, type ChatFile, type ChatModel } from "@crewtavo/core/assistantChat";
import { countryName } from "@crewtavo/core/countries";
import { marketingOn } from "@crewtavo/core/marketing";
import { PRESETS } from "@crewtavo/core/presets";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppEnv } from "../env";
import { ownOrigin } from "../lib/address";
import { requireCompany, requireUser } from "../lib/auth";
import { dbError, HttpError, readJson, uuid } from "../lib/http";
import { reportError } from "../lib/monitoring";
import { adminClient, aiChatClient, type Db } from "../lib/supabase";
import { countAiAsk } from "../services/ai";
import { holdToBudget } from "../services/aiSpend";
import { CATALOG, type AppId } from "../integrations/registry";
import { browsableModels, carryOn, chatAccessFor, chatAreasFor, chatFolder, chatModelFor, chatModels, chatServices, decide, messageView, questionNote, serviceOf, type BusinessFacts, type MessageRow, type Turn } from "../services/assistantChat";
import { analyticsSettings } from "../services/analytics";

export const assistant = new Hono<AppEnv>();

const OFF = "AI assistants are turned off for this company. An owner or admin can turn them on under Settings → AI assistants.";
const ROLE_OFF = "Crewtavo's AI isn't turned on for your role. An owner or admin can turn it on under Settings → AI assistants.";
const BUSY_HERE = "It's still answering in this chat. Wait for it to finish, or start a new chat.";
const NOT_FOUND = "That chat isn't there anymore.";
const NO_CHAT_AI = "There's no AI to answer yet. An owner or admin can add Claude, ChatGPT, OpenRouter or Ollama on the Apps page.";
const ROUTER_DOWN = "Couldn't get OpenRouter's models just now. Try again in a moment.";
const OLLAMA_DOWN = "Couldn't reach Ollama for its models just now. Try again in a moment.";
const NONE_ALLOWED = "None of the models chosen for your team is available right now. An owner or admin can choose others under Settings → AI assistants.";
const NOTHING_WAITING = "Nothing here is waiting for your OK anymore.";

/** Chats being answered on this server: one answer at a time in each, and the way to stop it. */
const answering = new Map<string, AbortController>();

const accessInput = z.object({ level: z.enum(CHAT_LEVELS), areas: z.array(z.string()).max(30).default([]) });
const settingsInput = { model: z.string().min(1).max(160), thinking: z.enum(CHAT_THINKING).default("standard"), access: accessInput };

interface Company {
  name: string;
  timezone: string;
  country: string | null;
  currency: string | null;
  trade: string | null;
  settings: Record<string, unknown>;
  enabled: boolean;
  readOnly: boolean;
  /** How far it may go for each role (core assistants.ts AiLimit). */
  limitFor: (role: Role) => AiLimit;
}

async function companyOf(admin: Db, companyId: string): Promise<Company> {
  const { data, error } = await admin.from("companies").select("name, timezone, country, currency, trade_preset, settings").eq("id", companyId).maybeSingle();
  if (error) throw dbError(error);
  if (!data) throw new HttpError(404, "That company isn't there anymore.");
  const switches = (data.settings as { assistants?: { enabled?: boolean; read_only?: boolean; roles?: unknown } } | null)?.assistants ?? {};
  return {
    name: data.name,
    timezone: data.timezone ?? "UTC",
    country: data.country ?? null,
    currency: data.currency ?? null,
    trade: data.trade_preset ?? null,
    settings: (data.settings ?? {}) as Record<string, unknown>,
    enabled: switches.enabled !== false,
    readOnly: switches.read_only === true,
    limitFor: (role) => aiLimitFor(switches, role),
  };
}

assistant.get("/assistant/options", requireUser, requireCompany(), async (c) => {
  const admin = adminClient(c.env);
  const [company, services, profile] = await Promise.all([
    companyOf(admin, c.var.companyId),
    chatServices(c.env, admin, c.var.companyId, false, askerOf(c)),
    admin.from("profiles").select("full_name").eq("user_id", c.var.userId).maybeSingle(),
  ]);
  const { models, model } = chatModels(c.env, services);
  const browsable = browsableModels(services);
  const limit = company.limitFor(c.var.role);
  const theirs = chatAreasFor(c.var.role, c.var.permissions, limit);
  return c.json({
    on: company.enabled && limit !== "off",
    off_reason: !company.enabled ? OFF : limit === "off" ? ROLE_OFF : models.length ? null : services.only ? NONE_ALLOWED : services.openrouter ? ROUTER_DOWN : services.ollama ? OLLAMA_DOWN : NO_CHAT_AI,
    read_only: company.readOnly,
    limit,
    models,
    model,
    // OpenRouter's models, hundreds of them, and Ollama's past the menu's few are a search away (GET /assistant/models).
    more_models: browsable.some((m) => !models.some((shown) => shown.id === m.id)) ? browsable.length : 0,
    areas: ASSISTANT_AREAS.filter((a) => theirs.includes(a.key)).map((a) => ({ key: a.key, label: a.label, group: a.group, money: a.money })),
    name: profile.data?.full_name ?? null,
  });
});

/** Every model of Ollama's and OpenRouter's the person may pick, OpenRouter's most used first: what the model picker searches. */
assistant.get("/assistant/models", requireUser, requireCompany(), async (c) => {
  const admin = adminClient(c.env);
  const company = await companyOf(admin, c.var.companyId);
  if (!company.enabled || company.limitFor(c.var.role) === "off") return c.json({ models: [] });
  return c.json({ models: browsableModels(await chatServices(c.env, admin, c.var.companyId)) });
});

/**
 * Every model the company's AI apps offer, whatever is chosen for the team now: what an owner or
 * admin picks from under Settings → AI assistants (the choice is settings.assistants.models, saved
 * with the other AI settings).
 */
assistant.get("/assistant/models/all", requireUser, requireCompany(ADMINS), async (c) => {
  const services = await chatServices(c.env, adminClient(c.env), c.var.companyId, true);
  const all = [...chatModels(c.env, services).models, ...browsableModels(services)];
  return c.json({ models: all.filter((m, i) => all.findIndex((o) => o.id === m.id) === i) });
});

/**
 * What Tavo is told of the business with each question, from its own records: its trade, country and
 * currency, the apps it has on (as the Apps page counts them, routes/apps.ts), and the owner's notes.
 */
async function businessOf(c: Context<AppEnv>, admin: Db, company: Company): Promise<BusinessFacts> {
  const { data } = await admin.from("integrations").select("provider").eq("company_id", c.var.companyId).eq("status", "connected");
  const s = company.settings;
  const on = (key: string) => (s[key] as { enabled?: boolean } | undefined)?.enabled === true;
  const builtIn: Partial<Record<AppId, boolean>> = {
    team_chat: on("team_chat"),
    website_analytics: analyticsSettings(s).enabled === true,
    website_forms: on("website_forms"),
    careers: on("careers"),
    drive: on("drive"),
    marketing: marketingOn(s),
    paving: on("paving_app"),
    roofing: on("roofing_app"),
    snow: on("snow_app"),
  };
  const ids = new Set<string>([...(data ?? []).map((r) => r.provider), ...Object.entries(builtIn).filter(([, v]) => v).map(([k]) => k)]);
  // Stripe set up for the whole server counts as the company's, as on the Apps page.
  if (c.env.STRIPE_SECRET_KEY) ids.add("stripe");
  const notes = ((s.assistants as { notes?: unknown } | undefined)?.notes);
  return {
    trade: (company.trade && PRESETS[company.trade]?.name) || null,
    country: company.country ? countryName(company.country) : null,
    currency: company.currency,
    // The AI apps it answers with aren't what a client's work needs.
    apps: CATALOG.filter((a) => ids.has(a.id) && a.category !== "AI").map((a) => a.name),
    notes: typeof notes === "string" && notes.trim() ? notes.trim().slice(0, TAVO_NOTES_CHARS) : null,
  };
}

/** The person asking, for their own ChatGPT plan. */
const askerOf = (c: Context<AppEnv>) => ({ userId: c.var.userId, role: c.var.role, permissions: c.var.permissions });

/** Everything an answer needs, checked before it starts streaming (so a problem is an ordinary error). */
async function prepare(c: Context<AppEnv>, asked: { model: string; thinking: Turn["thinking"]; access: { level: ChatAccess["level"]; areas: string[] } }, settling = false) {
  const admin = adminClient(c.env);
  const company = await companyOf(admin, c.var.companyId);
  if (!company.enabled) throw new HttpError(403, OFF);
  const limit = company.limitFor(c.var.role);
  if (limit === "off") throw new HttpError(403, ROLE_OFF);
  const services = await chatServices(c.env, admin, c.var.companyId, false, askerOf(c));
  if (!services.claude && !services.chatgpt && !services.openrouter && !services.ollama && !services.plan) throw new HttpError(501, NO_CHAT_AI);
  const model = chatModelFor(c.env, services, asked.model);
  if (!model) throw new HttpError(400, "That model isn't available here anymore. Pick another.");
  const access = chatAccessFor(asked.access as ChatAccess, c.var.role, c.var.permissions, company.readOnly, limit);
  // Out of budget (or asks for now), a new answer is turned away. An OK or a Skip for changes already waiting isn't:
  // they're made or dropped, and the AI isn't asked to carry on (`spent`), so the card never sits there unanswerable.
  let spent: string | undefined;
  try {
    await countAiAsk(c.env, c.var.companyId, c.var.userId);
    // The person's own ChatGPT plan costs the company nothing, so the company's budget doesn't hold it back.
    if (model.service !== "plan") await holdToBudget(admin, c.var.companyId, c.var.userId);
  } catch (error) {
    if (!settling || !(error instanceof HttpError) || error.status !== 429) throw error;
    spent = error.message;
  }
  const profile = await admin.from("profiles").select("full_name").eq("user_id", c.var.userId).maybeSingle();
  // Look only for this role works as the company's own: the tools that change things aren't offered.
  const readOnly = company.readOnly || limit === "read";
  return { admin, company, readOnly, services, model, access, thinking: asked.thinking, name: profile.data?.full_name ?? null, origin: await ownOrigin(c), spent, business: await businessOf(c, admin, company) };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

function turnFor(c: Context<AppEnv>, p: Prepared, model: ChatModel, history: MessageRow[], answer: MessageRow, emit: Turn["emit"], stopped?: AbortSignal): Turn {
  return {
    env: c.env,
    admin: p.admin,
    ctx: {
      // Marked as the AI's, so the database holds it to the same guards as an assistant from outside.
      db: aiChatClient(c.env, c.var.token),
      env: c.env,
      userId: c.var.userId,
      companyId: c.var.companyId,
      timezone: p.company.timezone,
      country: p.company.country,
      role: c.var.role,
      permissions: c.var.permissions,
      access: null,
      origin: p.origin,
      assistants: { enabled: p.company.enabled, read_only: p.readOnly },
      chatFiles: history.filter((r) => r.role === "user").flatMap((r) => r.files ?? []),
    },
    access: p.access,
    readOnly: p.readOnly,
    model,
    thinking: p.thinking,
    services: p.services,
    history,
    answer,
    emit,
    stopped,
    spent: p.spent,
  };
}

/** One of the person's own chats in this company, and its messages oldest first. */
async function loadChat(c: Context<AppEnv>, admin: Db, chatId: string) {
  const { data: chat, error } = await admin.from("assistant_chats").select("id, title, user_id, company_id").eq("id", chatId).maybeSingle();
  if (error) throw dbError(error);
  if (!chat || chat.user_id !== c.var.userId || chat.company_id !== c.var.companyId) throw new HttpError(404, NOT_FOUND);
  const rows = await admin.from("assistant_messages").select("*").eq("chat_id", chatId).order("created_at").order("id");
  if (rows.error) throw dbError(rows.error);
  return { chat, rows: rows.data as unknown as MessageRow[] };
}

/** The question an answer is for, and everything before it: what the answer goes on from. */
function upTo(rows: MessageRow[], questionId: string): MessageRow[] {
  const at = rows.findIndex((r) => r.id === questionId);
  return rows.slice(0, at + 1).filter((r) => r.role === "user" || r.reply_to !== questionId);
}

const lastQuestion = (rows: MessageRow[]) => rows.filter((r) => r.role === "user").at(-1) ?? null;

/** The model an answer was written with, as offered now (or as it was, if no longer offered). */
function modelOf(offered: ChatModel[], id: string | null, fallback: ChatModel): ChatModel {
  if (!id) return fallback;
  // A stored answer names the real model; the menu may offer it under the company's name for it.
  const known = offered.find((m) => m.id === id || m.target?.id === id);
  return known ? { ...known, id } : { id, service: serviceOf(id), name: id, about: "" };
}

/** Streams the answer while `work` writes it, and lets the chat be asked again once it's done. */
function stream(c: Context<AppEnv>, chatId: string, work: (emit: Turn["emit"]) => Promise<void>) {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (sse) => {
    // A browser that goes away doesn't stop the answer: it's saved, and there when they're back.
    // Each event is written after the one before it, and the stream stays open until the last is
    // out: it closes when this returns, and the page should hear how the answer ended first.
    let sent: Promise<unknown> = Promise.resolve();
    const emit = (event: ChatEvent) => void (sent = sent.then(() => sse.writeSSE({ event: event.type, data: JSON.stringify(event) })).catch(() => undefined));
    // Something every quarter minute while it thinks or works, so a proxy keeps the stream open and the page can tell a dead one from a quiet one.
    const beat = setInterval(() => void (sent = sent.then(() => sse.writeSSE({ data: "{}" })).catch(() => undefined)), 15_000);
    try {
      await work(emit);
    } catch (error) {
      reportError(error, { feature: "assistant_chat" });
      emit({ type: "error", message: error instanceof HttpError ? error.message : "Something went wrong. Try again." });
    } finally {
      clearInterval(beat);
      answering.delete(chatId);
      await sent;
    }
  });
}

/** Takes the chat for one answer; the signal says when the person stopped it. */
function hold(chatId: string): AbortSignal {
  if (answering.has(chatId)) throw new HttpError(409, BUSY_HERE);
  const stop = new AbortController();
  answering.set(chatId, stop);
  return stop.signal;
}

/**
 * Before a new question: an answer still waiting for an OK is closed (nothing it asked about is made)
 * and one left half-written by a server that stopped is marked as stopped.
 */
async function tidy(c: Context<AppEnv>, p: Prepared, rows: MessageRow[]) {
  for (const row of rows) {
    if (row.role !== "assistant") continue;
    if (row.state === "working") {
      const { error } = await p.admin.from("assistant_messages").update({ state: "failed" }).eq("id", row.id);
      if (error) throw dbError(error);
      row.state = "failed";
    } else if (row.state === "waiting" && row.current) {
      const turn = turnFor(c, p, modelOf([], row.model, p.model), [], row, () => undefined);
      await decide(turn, new Set(), false);
    }
  }
}

const contextInput = z.object({ kind: z.enum(["job", "client", "quote", "invoice", "request"]), id: uuid, label: z.string().trim().min(1).max(120) });
const fileInput = z.object({ path: z.string().max(300), name: z.string().trim().min(1).max(200), type: z.string().max(100).regex(/^([\w.+-]+\/[\w.+-]+)?$/), size: z.number().int().min(0) });

/**
 * The photos and files sent with a question, as they're kept on it: each one in the person's own
 * chat folder, really there, of a kind the chat takes and the model picked can be shown. Its size
 * is what's stored, and its name is kept clear of what would read as markup to the AI.
 */
async function filesOf(c: Context<AppEnv>, admin: Db, model: ChatModel, sent: Array<z.infer<typeof fileInput>>): Promise<ChatFile[]> {
  const folder = chatFolder(c.var.companyId, c.var.userId);
  const files: ChatFile[] = [];
  for (const file of sent) {
    const stored = file.path.startsWith(folder) ? file.path.slice(folder.length) : "";
    if (!/^[0-9a-f-]{36}\.[a-z0-9]{1,8}$/.test(stored) || files.some((f) => f.path === file.path)) throw new HttpError(400, "That attachment isn't one of yours. Attach it again.");
    const name = file.name.replace(/[\u0000-\u001f"<>]/g, "").trim().slice(0, 120) || "file";
    const kind = chatFileKind({ name, type: file.type });
    if (!kind) throw new HttpError(400, `Crewtavo's AI can't read ${name}. It takes photos, PDFs and text files.`);
    if (!modelTakes(model, kind)) throw new HttpError(400, `${model.name} can't ${kind === "photo" ? "see photos" : "read PDFs"}. Pick another model, or take ${name} off.`);
    const { data, error } = await admin.storage.from("files").list(folder.slice(0, -1), { search: stored, limit: 1 });
    const found = data?.find((o) => o.name === stored);
    const size = Number((found?.metadata as { size?: unknown } | null)?.size);
    if (error || !found || !Number.isFinite(size)) throw new HttpError(400, `${name} didn't finish uploading. Attach it again.`);
    if (size > CHAT_FILE_BYTES) throw new HttpError(400, `${name} is larger than ${Math.round(CHAT_FILE_BYTES / 1024 / 1024)} MB.`);
    files.push({ path: file.path, name, type: file.type, size });
  }
  return files;
}

assistant.post("/assistant/ask", requireUser, requireCompany(), async (c) => {
  const body = await readJson(
    c,
    z
      .object({ chat_id: uuid.optional(), text: z.string().trim().max(20_000), files: z.array(fileInput).max(CHAT_FILES_MOST).default([]), context: contextInput.nullable().optional(), ...settingsInput })
      .refine((b) => b.text.length > 0 || b.files.length > 0, "Type a message, or attach something."),
  );
  const p = await prepare(c, body);
  const files = await filesOf(c, p.admin, p.model, body.files);
  let chatId = body.chat_id;
  let rows: MessageRow[] = [];
  let title: string;
  if (chatId) {
    const loaded = await loadChat(c, p.admin, chatId);
    rows = loaded.rows;
    title = loaded.chat.title;
  } else {
    title = (body.text || files[0]!.name).replace(/\s+/g, " ").slice(0, 80);
    const { data, error } = await p.admin.from("assistant_chats").insert({ company_id: c.var.companyId, user_id: c.var.userId, title }).select("id").single();
    if (error) throw dbError(error);
    chatId = data.id;
  }
  const stopped = hold(chatId);
  try {
    await tidy(c, p, rows);
    const context = body.context ?? null;
    const note = questionNote({ now: new Date(), timezone: p.company.timezone, name: p.name, role: c.var.role, permissions: c.var.permissions, company: p.company.name, business: p.business, access: p.access, context });
    const question = await p.admin.from("assistant_messages").insert({ chat_id: chatId, role: "user", text: body.text, context, note, files } as never).select("*").single();
    if (question.error) throw dbError(question.error);
    const answer = await p.admin.from("assistant_messages").insert({ chat_id: chatId, role: "assistant", reply_to: question.data.id, state: "working", model: p.model.id }).select("*").single();
    if (answer.error) throw dbError(answer.error);
    await p.admin.from("assistant_chats").update({ updated_at: new Date().toISOString() }).eq("id", chatId);
    const q = question.data as unknown as MessageRow;
    const a = answer.data as unknown as MessageRow;
    const id = chatId;
    return stream(c, id, async (emit) => {
      emit({ type: "start", chat: { id, title }, question: messageView(q), answer: messageView(a) });
      await carryOn(turnFor(c, p, p.model, [...rows, q], a, emit, stopped));
    });
  } catch (error) {
    answering.delete(chatId);
    throw error;
  }
});

/** An answer, the chat it's in, and that it's an answer to the chat's last question. */
async function lastAnswer(c: Context<AppEnv>, admin: Db, answerId: string) {
  const { data, error } = await admin.from("assistant_messages").select("chat_id").eq("id", answerId).maybeSingle();
  if (error) throw dbError(error);
  if (!data) throw new HttpError(404, NOT_FOUND);
  const { chat, rows } = await loadChat(c, admin, data.chat_id);
  const answer = rows.find((r) => r.id === answerId)!;
  const question = lastQuestion(rows);
  if (answer.role !== "assistant" || !question || answer.reply_to !== question.id) throw new HttpError(409, "Only the last answer can be asked again.");
  return { chat, rows, answer, question };
}

assistant.post("/assistant/answers/:id/retry", requireUser, requireCompany(), async (c) => {
  const answerId = uuid.parse(c.req.param("id"));
  const body = await readJson(c, z.object(settingsInput));
  const p = await prepare(c, body);
  const { chat, rows, question } = await lastAnswer(c, p.admin, answerId);
  const stopped = hold(chat.id);
  try {
    // Asked again with what's chosen now: the question's note says so, and what the earlier tries already changed.
    const already = rows.filter((r) => r.reply_to === question.id).flatMap((r) => r.steps.filter((s) => s.changed && s.ok).map((s) => s.label));
    const note = questionNote({ now: new Date(), timezone: p.company.timezone, name: p.name, role: c.var.role, permissions: c.var.permissions, company: p.company.name, business: p.business, access: p.access, context: question.context, already: already.slice(0, 40) });
    const updated = await p.admin.from("assistant_messages").update({ note }).eq("id", question.id);
    if (updated.error) throw dbError(updated.error);
    question.note = note;
    const hidden = await p.admin.from("assistant_messages").update({ current: false }).eq("reply_to", question.id);
    if (hidden.error) throw dbError(hidden.error);
    const answer = await p.admin.from("assistant_messages").insert({ chat_id: chat.id, role: "assistant", reply_to: question.id, state: "working", model: p.model.id }).select("*").single();
    if (answer.error) throw dbError(answer.error);
    const a = answer.data as unknown as MessageRow;
    return stream(c, chat.id, async (emit) => {
      emit({ type: "start", chat: { id: chat.id, title: chat.title }, question: null, answer: messageView(a) });
      await carryOn(turnFor(c, p, p.model, upTo(rows, question.id), a, emit, stopped));
    });
  } catch (error) {
    answering.delete(chat.id);
    throw error;
  }
});

assistant.post("/assistant/answers/:id/decide", requireUser, requireCompany(), async (c) => {
  const answerId = uuid.parse(c.req.param("id"));
  const body = await readJson(c, z.object({ approve: z.array(z.string().max(200)).max(50), ...settingsInput }));
  const p = await prepare(c, body, true);
  const { chat, rows, answer, question } = await lastAnswer(c, p.admin, answerId);
  if (answer.state !== "waiting" || !answer.current) throw new HttpError(409, NOTHING_WAITING);
  const stopped = hold(chat.id);
  try {
    // It carries on with the service that asked: its record of the conversation is in that service's shape.
    const { models } = chatModels(c.env, p.services);
    const model = modelOf(models, answer.model, p.model);
    if (!p.services[model.service]) throw new HttpError(409, "The AI that asked for this isn't connected anymore. Ask again with another model.");
    // Taken only while it's still waiting, so an OK sent twice (or to two servers) makes its changes once.
    const working = await p.admin.from("assistant_messages").update({ state: "working" }).eq("id", answer.id).eq("state", "waiting").select("id");
    if (working.error) throw dbError(working.error);
    if (!working.data.length) throw new HttpError(409, NOTHING_WAITING);
    return stream(c, chat.id, async (emit) => {
      // As it is now: carrying on, so the card steps aside while its changes are made.
      emit({ type: "start", chat: { id: chat.id, title: chat.title }, question: null, answer: messageView({ ...answer, state: "working" }) });
      await decide(turnFor(c, p, model, upTo(rows, question.id), answer, emit, stopped), new Set(body.approve));
    });
  } catch (error) {
    answering.delete(chat.id);
    throw error;
  }
});

/**
 * Stops the answer being written in one of the person's chats. What it has said and done so far is
 * kept; nothing more runs. (An answer no server is writing anymore is tidied by the next question.)
 */
assistant.post("/assistant/chats/:id/stop", requireUser, requireCompany(), async (c) => {
  const chatId = uuid.parse(c.req.param("id"));
  const { data: chat, error } = await adminClient(c.env).from("assistant_chats").select("user_id, company_id").eq("id", chatId).maybeSingle();
  if (error) throw dbError(error);
  if (!chat || chat.user_id !== c.var.userId || chat.company_id !== c.var.companyId) throw new HttpError(404, NOT_FOUND);
  answering.get(chatId)?.abort();
  return c.json({ ok: true });
});

/** Carry on from another try of the last answer (the arrows under it). */
assistant.post("/assistant/answers/:id/show", requireUser, requireCompany(), async (c) => {
  const answerId = uuid.parse(c.req.param("id"));
  const admin = adminClient(c.env);
  const { chat, question } = await lastAnswer(c, admin, answerId);
  if (answering.has(chat.id)) throw new HttpError(409, BUSY_HERE);
  const hidden = await admin.from("assistant_messages").update({ current: false }).eq("reply_to", question.id);
  if (hidden.error) throw dbError(hidden.error);
  const shown = await admin.from("assistant_messages").update({ current: true }).eq("id", answerId);
  if (shown.error) throw dbError(shown.error);
  return c.json({ ok: true });
});

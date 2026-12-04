/**
 * Crewtavo's own AI chat: a person asks, and Claude or ChatGPT answers using the same tools
 * Crewtavo gives connected assistants (assistant-tools/), run as that person, so it sees and changes
 * only what their role allows. What it may change without asking is chosen in the chat
 * (core assistantChat.ts); anything else waits in "Needs your OK" until the person decides, and the
 * answer carries on from there.
 *
 * Which service answers is the model the person picks: Claude with the company's Claude key or the
 * deployment's, ChatGPT with the company's OpenAI key (a person's own ChatGPT plan isn't used here).
 *
 * An answer keeps the service's own record of what it did (`transcript`: its tool calls and their
 * results, kept exactly as they were so the conversation can carry on), and what the page shows
 * (`text`, `steps`, `changes`). Each round is saved as it finishes.
 */
import Anthropic from "@anthropic-ai/sdk";
import { areasForRole, ASSISTANT_TOOL_LABELS, assistantAreaLabel, isMoneyArea, ROLE_LABELS, type AiLimit, type AssistantAccess, type AssistantArea, type Permission, type Role } from "@crewtavo/core";
import {
  CHAT_LEVELS_UNDER,
  CLAUDE_CHAT_MODELS,
  DEFAULT_CLAUDE_CHAT_MODEL,
  chatAlwaysAsks,
  runsWithoutAsking,
  type ChatAccess,
  type ChatChange,
  type ChatContext,
  type ChatEvent,
  type ChatMessage,
  type ChatModel,
  type ChatStep,
  type ChatThought,
  type ChatThinking,
} from "@crewtavo/core/assistantChat";
import { z } from "zod";
import { TOOLS } from "../assistant-tools";
import type { ToolContext } from "../assistant-tools/tool";
import type { Env } from "../env";
import { OpenAiProblem, pickModel, respondWithKey } from "../integrations/openai";
import { loadSecret } from "../integrations/tokens";
import { ASSISTANT_INSTRUCTIONS, summarizeCall } from "../lib/assistants";
import { HttpError } from "../lib/http";
import { reportError } from "../lib/monitoring";
import type { Db } from "../lib/supabase";
import { aiChoice, BUSY, claudeApi, companyAnthropicKey, CUT_OFF, DECLINED, HAD_A_PROBLEM, type OpenAiSettings } from "./ai";
import { claudeTokens, openAiTokens, recordAiUse, type OpenAiUsage } from "./aiSpend";

// ---------------------------------------------------------------------------------------------
// Services and models
// ---------------------------------------------------------------------------------------------

export interface ChatServices {
  claude: { apiKey: string } | null;
  chatgpt: { apiKey: string; settings: OpenAiSettings } | null;
  /** The service the company's other AI features use (services/ai.ts companyAi): its model is picked first. */
  preferred: "claude" | "chatgpt";
}

/** The services a company's chat can use: its own Claude key or the deployment's, and its OpenAI key. */
export async function chatServices(env: Env, admin: Db, companyId: string): Promise<ChatServices> {
  const [own, openai] = await Promise.all([companyAnthropicKey(env, admin, companyId), loadSecret(env, admin, companyId, "chatgpt").then((s) => s?.api_key ?? null, () => null)]);
  const claudeKey = own ?? env.ANTHROPIC_API_KEY ?? null;
  let chatgpt: ChatServices["chatgpt"] = null;
  if (openai) {
    const { data } = await admin.from("integrations").select("settings").eq("company_id", companyId).eq("provider", "chatgpt").maybeSingle();
    chatgpt = { apiKey: openai, settings: (data?.settings ?? {}) as OpenAiSettings };
  }
  let preferred: ChatServices["preferred"] = openai && !own ? "chatgpt" : "claude";
  if (own && openai) {
    const { data } = await admin.from("companies").select("settings").eq("id", companyId).maybeSingle();
    preferred = aiChoice(data?.settings) ?? "claude";
  }
  if (!claudeKey) preferred = "chatgpt";
  return { claude: claudeKey ? { apiKey: claudeKey } : null, chatgpt, preferred };
}

/** The models offered, Claude's then ChatGPT's, and the one picked to begin with. */
export function chatModels(env: Env, services: ChatServices): { models: ChatModel[]; model: string | null } {
  const models: ChatModel[] = [];
  let claudeDefault: string | null = null;
  if (services.claude) {
    models.push(...CLAUDE_CHAT_MODELS);
    claudeDefault = DEFAULT_CLAUDE_CHAT_MODEL;
    // A server set to a model of its own (AI_MODEL) offers it too, and starts with it.
    if (env.AI_MODEL) {
      if (!models.some((m) => m.id === env.AI_MODEL)) models.push({ id: env.AI_MODEL, service: "claude", name: env.AI_MODEL, about: "The model this server is set to" });
      claudeDefault = env.AI_MODEL;
    }
  }
  let chatgptDefault: string | null = null;
  if (services.chatgpt) {
    const { settings } = services.chatgpt;
    const listed = settings.models ?? [];
    chatgptDefault = pickModel(env, listed, settings.model) ?? settings.model ?? null;
    const ids = [...new Set([chatgptDefault, ...listed.map((m) => m.slug)].filter((id): id is string => Boolean(id)))].slice(0, 6);
    for (const id of ids) models.push({ id, service: "chatgpt", name: listed.find((m) => m.slug === id)?.display_name || id, about: "" });
  }
  return { models, model: (services.preferred === "chatgpt" ? chatgptDefault : claudeDefault) ?? claudeDefault ?? chatgptDefault };
}

/** The areas a person may pick for the chat to change without asking: their role's, and no money under Make changes. */
export function chatAreasFor(role: Role, permissions: Permission[], limit: AiLimit): AssistantArea[] {
  return areasForRole(role, permissions).filter((a) => limit === "full" || !isMoneyArea(a));
}

/**
 * What a person may choose in a chat: no more than their role, nor the limit set for it (the
 * highest level it leaves, when they asked for more), and only looking when the company keeps
 * assistants to that.
 */
export function chatAccessFor(asked: ChatAccess, role: Role, permissions: Permission[], readOnly: boolean, limit: AiLimit = "full"): ChatAccess {
  const levels = readOnly ? CHAT_LEVELS_UNDER.read : CHAT_LEVELS_UNDER[limit];
  const level = levels.includes(asked.level) ? asked.level : (levels.at(-1) ?? "read");
  const theirs = chatAreasFor(role, permissions, limit);
  return { level, areas: level === "areas" ? asked.areas.filter((a) => theirs.includes(a)) : [] };
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

/** What a change says it will do, for the person to OK. Added to every tool that changes something, and taken off before it runs. */
export const CHANGE_SUMMARY = "change_summary";

interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}
let toolDefs: ToolDef[] | null = null;

/** Every tool, always in the same order with the same words, so the services can keep them cached between asks. */
export function chatToolDefs(): ToolDef[] {
  return (toolDefs ??= Object.entries(TOOLS).map(([name, t]) => {
    const schema = z.toJSONSchema(t.input, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    // The company is the one the chat is in, never one it names.
    const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
    delete properties.company_id;
    const required = ((schema.required as string[] | undefined) ?? []).filter((k) => k !== "company_id");
    if (t.area) {
      properties[CHANGE_SUMMARY] = {
        type: "string",
        description: "One short line for the person, saying exactly what this change will do, with names, dates and amounts (\"Schedule Job #1042 for Marco's crew, Thu Dec 4, 1–5 pm\").",
      };
      required.push(CHANGE_SUMMARY);
    }
    return { name, description: t.description, schema: { ...schema, type: "object", properties, ...(required.length ? { required } : {}) } };
  }));
}

/** A tool's label as something to do: "Scheduled a visit" as "Schedule a visit". */
const TO_DO: Record<string, string> = {
  Added: "Add", Answered: "Answer", Approved: "Approve", Archived: "Archive", Asked: "Ask", Billed: "Bill", Cancelled: "Cancel", Changed: "Change", Checked: "Check", Clocked: "Clock",
  Created: "Create", Deleted: "Delete", Drew: "Draw", Edited: "Edit", Gave: "Give", Imported: "Import", Invited: "Invite", Invoiced: "Invoice", Logged: "Log",
  Made: "Make", Marked: "Mark", Merged: "Merge", Moved: "Move", Organized: "Organize", Priced: "Price", Recorded: "Record", Removed: "Remove", Replied: "Reply",
  Saved: "Save", Scheduled: "Schedule", Sent: "Send", Stopped: "Stop", Took: "Take", Turned: "Turn", Undid: "Undo", Voided: "Void", Wrote: "Write",
};
export function changeLabel(tool: string): string {
  const done = ASSISTANT_TOOL_LABELS[tool] ?? tool;
  const [first, ...rest] = done.split(" ");
  return TO_DO[first!] ? [TO_DO[first!], ...rest].join(" ") : done;
}

/** A change's details for the card: each field it was given, in words. Ids and long text stay out. */
const ADDRESS_PARTS = /^(line[12]|city|state|region|zip|postal_code|country)$/;

export function changeDetails(args: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const words = (key: string) => key.replace(/_id$/, "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const show = (v: unknown): string | null => {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "string") return /^[0-9a-f-]{36}$/i.test(v) ? null : v.length > 160 ? `${v.slice(0, 157)}…` : v;
    if (typeof v === "number") return String(v);
    if (typeof v === "boolean") return v ? "Yes" : "No";
    if (Array.isArray(v)) {
      const items = v.map((item) => (item && typeof item === "object" ? Object.values(item).map(show).filter(Boolean).join(" · ") : show(item))).filter(Boolean);
      return items.length ? items.slice(0, 8).join("\n") + (items.length > 8 ? `\nand ${items.length - 8} more` : "") : null;
    }
    // An address reads as one ("418 Birch Ln, Springfield"); anything else names its parts.
    if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => (show(x) ? (ADDRESS_PARTS.test(k) ? show(x) : `${words(k)}: ${show(x)}`) : null)).filter(Boolean).join(", ") || null;
    return null;
  };
  for (const [key, value] of Object.entries(args)) {
    if (key === CHANGE_SUMMARY || key === "company_id") continue;
    const text = show(value);
    if (text) out.push([words(key), text]);
  }
  return out.slice(0, 12);
}

/** Tool results past this are cut short: a whole client list is more than an answer needs. */
const MOST_RESULT_CHARS = 60_000;

interface ToolRun {
  ok: boolean;
  text: string;
}

async function runTool(turn: Turn, name: string, input: unknown, access: AssistantAccess): Promise<ToolRun> {
  const t = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!t) return { ok: false, text: `There's no tool called ${name}.` };
  const args = { ...((input && typeof input === "object" ? input : {}) as Record<string, unknown>) };
  delete args[CHANGE_SUMMARY];
  delete args.company_id;
  const parsed = t.input.safeParse(args);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.length ? i.path.join(".") : "arguments"}: ${i.message}`);
    return { ok: false, text: `Invalid arguments. ${problems.slice(0, 10).join("; ")}${problems.length > 10 ? `; and ${problems.length - 10} more` : ""}` };
  }
  let run: ToolRun;
  try {
    const value = await t.run({ ...turn.ctx, access }, parsed.data);
    const text = JSON.stringify(value ?? null);
    run = { ok: true, text: text.length > MOST_RESULT_CHARS ? `${text.slice(0, MOST_RESULT_CHARS)}… (cut short: ask for less, or narrow it down)` : text };
  } catch (error) {
    run = { ok: false, text: error instanceof Error ? error.message : "The tool failed." };
  }
  await audit(turn, name, run.ok, run.ok ? summarizeCall(parsed.data) : run.text.slice(0, 200));
  return run;
}

/** Recent assistant activity (Settings → AI assistants) lists the chat's tool calls with the rest. */
async function audit(turn: Turn, tool: string, ok: boolean, detail: string | null) {
  const { error } = await turn.admin.from("assistant_calls").insert({ company_id: turn.ctx.companyId, user_id: turn.ctx.userId, oauth_client: "crewtavo", tool, ok, detail });
  if (error) reportError(new Error(`Couldn't log an assistant call: ${error.message}`), { feature: "assistants", tool, company_id: turn.ctx.companyId });
}

/** What a change that ran without asking may do, as the tools check it (assistant-tools/tool.ts requireArea). */
function autoAccess(access: ChatAccess): AssistantAccess {
  if (access.level === "full") return { level: "full", areas: [] };
  if (access.level === "changes") return { level: "full_no_money", areas: [] };
  return { level: "areas", areas: access.areas };
}
/** A change the person OK'd runs with everything their role allows. */
const APPROVED: AssistantAccess = { level: "full", areas: [] };

const LOOK_ONLY = "Look only is on in this chat, so nothing was changed. If the person wants it changed, they can choose Ask first or more in the menu beside the message box.";
const COMPANY_LOOK_ONLY = "Here the AI can only look things up, not make changes: the company keeps it to that, for everyone or for the person's role. An owner or admin can change this in Crewtavo, under Settings → AI assistants.";
const SKIPPED = "The person chose not to make this change, so it wasn't made.";
const MOVED_ON = "The person asked something else instead of OKing this change, so it wasn't made.";

// ---------------------------------------------------------------------------------------------
// What the AI is told
// ---------------------------------------------------------------------------------------------

const SYSTEM = [
  ASSISTANT_INSTRUCTIONS,
  "",
  "You're the assistant inside Crewtavo itself: the person is signed in and talking with you on its Assistant page, or in its panel beside a record they have open. A note with each of their messages says who they are, the time, what they have open, and what you may change.",
  "Answer in short, plain sentences, as a capable office manager would. Use Markdown: a short list or a table for several records, bold for the name or number that matters. Link to a record you mention with a Markdown link to its page: /jobs/<id>, /clients/<id>, /quotes/<id>, /invoices/<id>, /requests/<id>.",
  "When a change needs the person's OK, Crewtavo shows it to them in a card with an OK button and waits: make the tool call, and don't ask them to type yes first. Give every change a change_summary. After making changes, say in a sentence or two what changed.",
  "",
  "About you, for when they ask what you are or what you can do: you're Crewtavo's assistant, with no other name, and you act as the person you're talking with. You see and change only what their role in Crewtavo allows. You look things up across the business, make changes with your tools, draft quotes, reports and setup, and read the company's own guides (search_sops) and Crewtavo's help (read_crewtavo_docs). You can't browse the web, and anything that reaches a client goes through what Crewtavo itself sends.",
  "Which of your changes wait for their OK is the permission they pick in the menu beside the message box: Look only, Ask first (where everyone starts), Make changes, Chosen areas or Full access. An owner or admin sets the most each role may pick, and can give each person a monthly AI budget, under Settings → AI assistants. Each answer is paid for on the company's Claude or OpenAI key; once someone's budget is spent, you can't answer them until next month or until it's raised.",
  "For how a Crewtavo screen, setting or feature works, read Crewtavo's help with read_crewtavo_docs rather than guessing, and link the page you used.",
].join("\n");

/** Told with the levels that change things on its own (core chatAlwaysAsks). */
const ALWAYS_ASKS = " Sending anything to a client, posting publicly, inviting someone and turning an automation on always wait for their OK.";
const NEVER_TO_AI_ADDRESSES = " Nothing you send goes to an address you or another assistant put on file, and a rule that emails or texts clients is turned on by the person in Crewtavo.";

const LEVEL_NOTE: Record<ChatAccess["level"], string> = {
  read: "Look only: don't change anything. If they want a change, say they can choose Ask first or more in the menu beside the message box.",
  ask: "Ask first: every change you make waits for their OK.",
  changes: "Make changes: changes run straight away, except deleting and anything with money (prices, quotes, invoices, payments, pay, promo codes), which waits for their OK." + ALWAYS_ASKS,
  areas: "Chosen areas: changes there run straight away; anything else waits for their OK." + ALWAYS_ASKS,
  full: "Full access: your changes run straight away, deleting, money and sending included; only sending a campaign waits for their OK." + NEVER_TO_AI_ADDRESSES,
};

/** The note told with each question: when, who, what they have open, and what it may change. */
export function questionNote(input: { now: Date; timezone: string; name: string | null; role: Role; company: string; access: ChatAccess; context: ChatContext | null }): string {
  const when = new Intl.DateTimeFormat("en-US", { timeZone: input.timezone, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(input.now);
  const level =
    input.access.level === "areas"
      ? `${LEVEL_NOTE.areas} The areas: ${input.access.areas.map(assistantAreaLabel).join(", ") || "none"}.`
      : LEVEL_NOTE[input.access.level];
  return [
    `It's ${when} (${input.timezone}).`,
    `You're talking with ${input.name || "someone on the team"}, ${ROLE_LABELS[input.role] ?? input.role} at ${input.company}.`,
    input.context ? `They have ${input.context.label} open (${input.context.kind} ${input.context.id}).` : null,
    `What you may change: ${level}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------------------------

export interface MessageRow {
  id: string;
  chat_id: string;
  role: "user" | "assistant";
  reply_to: string | null;
  current: boolean;
  text: string;
  context: ChatContext | null;
  note: string | null;
  steps: ChatStep[];
  changes: ChatChange[];
  thought: ChatThought | null;
  state: ChatMessage["state"];
  model: string | null;
  transcript: unknown[];
  pending: Pending | null;
  created_at: string;
}

interface Call {
  id: string;
  name: string;
  input: unknown;
}
/** A round that stopped for an OK: every call it made, in order, and what those that ran returned. */
interface Pending {
  calls: Call[];
  results: Record<string, ToolRun>;
}

export interface Turn {
  env: Env;
  admin: Db;
  ctx: ToolContext;
  access: ChatAccess;
  /** The company keeps assistants to looking (Settings → AI assistants). */
  readOnly: boolean;
  model: ChatModel;
  thinking: ChatThinking;
  services: ChatServices;
  /** The chat so far, oldest first: this question last, and the answer being written not among them. */
  history: MessageRow[];
  answer: MessageRow;
  emit: (event: ChatEvent) => void;
}

/** The most rounds of tool calls one answer makes before it stops and says so. */
const MOST_ROUNDS = 16;

export const serviceOf = (model: string | null) => (model && !model.startsWith("claude") ? "chatgpt" : "claude");

export function messageView(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    role: row.role,
    reply_to: row.reply_to,
    current: row.current,
    text: row.text,
    context: row.context,
    steps: row.steps,
    changes: row.changes,
    thought: row.thought ?? null,
    state: row.state,
    model: row.model,
    created_at: row.created_at,
  };
}

async function save(turn: Turn, fields: Partial<MessageRow> = {}) {
  Object.assign(turn.answer, fields);
  const { text, steps, changes, thought, state, transcript, pending, model } = turn.answer;
  // assistant_messages.text holds 100,000 characters: a longer answer is saved cut short rather than not at all.
  const kept = thought && { ms: thought.ms, text: thought.text.slice(0, 50_000) };
  const { error } = await turn.admin.from("assistant_messages").update({ text: text.slice(0, 100_000), steps, changes, thought: kept, state, transcript, pending, model } as never).eq("id", turn.answer.id);
  if (error) throw new Error(error.message);
}

/** Writes the answer, from where it is: a new one, or one carrying on after an OK. */
export async function carryOn(turn: Turn): Promise<void> {
  const service = provider(turn);
  const base = conversation(service, turn.history);
  try {
    for (let round = 0; round < MOST_ROUNDS; round++) {
      const out = await service.step(
        turn,
        [...base, ...turn.answer.transcript],
        (text, block) => {
          const piece = block && turn.answer.text.trim() ? `\n\n${text}` : text;
          turn.answer.text += piece;
          if (piece) turn.emit({ type: "text", text: piece });
        },
        (text, block, ms) => {
          const was = turn.answer.thought ?? { text: "", ms: 0 };
          const piece = block && was.text.trim() ? `\n\n${text}` : text;
          turn.answer.thought = { text: was.text + piece, ms: was.ms + ms };
          if (piece || ms) turn.emit({ type: "thinking", text: piece, ms });
        },
      );
      turn.answer.transcript.push(...out.entries);
      if (out.stop === "refused") return await fail(turn, DECLINED);
      if (!out.calls.length) {
        if (out.stop === "cut_off") turn.answer.text += `\n\n_${CUT_OFF}_`;
        return await finish(turn, "done");
      }
      if (out.stop === "cut_off") return await fail(turn, CUT_OFF);

      const results: Record<string, ToolRun> = {};
      const waiting: ChatChange[] = [];
      for (const call of out.calls) {
        const t = Object.hasOwn(TOOLS, call.name) ? TOOLS[call.name] : undefined;
        if (t?.area && turn.readOnly) results[call.id] = { ok: false, text: COMPANY_LOOK_ONLY };
        else if (t?.area && turn.access.level === "read") results[call.id] = { ok: false, text: LOOK_ONLY };
        else if (t?.area && (chatAlwaysAsks(turn.access.level, call.name, call.input) || !runsWithoutAsking(turn.access, t.area, t.destructive === true))) waiting.push(changeOf(call));
        else results[call.id] = await step(turn, call, t?.area ? autoAccess(turn.access) : APPROVED);
      }
      if (waiting.length) {
        await save(turn, { changes: [...turn.answer.changes, ...waiting], pending: { calls: out.calls, results }, state: "waiting" });
        turn.emit({ type: "done", answer: messageView(turn.answer) });
        return;
      }
      turn.answer.transcript.push(...service.results(out.calls.map((c) => ({ id: c.id, ...results[c.id]! }))));
      await save(turn);
    }
    turn.answer.text += "\n\n_That took more steps than I take in one go, so I stopped here. Say “keep going” and I'll carry on._";
    await finish(turn, "done");
  } catch (error) {
    await fail(turn, problemWords(error, turn.model));
  }
}

async function step(turn: Turn, call: Call, access: AssistantAccess): Promise<ToolRun> {
  const run = await runTool(turn, call.name, call.input, access);
  const done: ChatStep = { tool: call.name, label: ASSISTANT_TOOL_LABELS[call.name] ?? call.name, ok: run.ok };
  turn.answer.steps = [...turn.answer.steps, done];
  turn.emit({ type: "step", step: done });
  return run;
}

function changeOf(call: Call): ChatChange {
  const args = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const summary = typeof args[CHANGE_SUMMARY] === "string" && args[CHANGE_SUMMARY].trim() ? args[CHANGE_SUMMARY].trim().slice(0, 300) : changeLabel(call.name);
  return { id: call.id, tool: call.name, label: changeLabel(call.name), summary, details: changeDetails(args), state: "waiting" };
}

/**
 * The person's decision on the changes waiting: those approved run (with everything their role
 * allows), the rest are told to the AI as not made, and the answer carries on. With `carry` false
 * (they asked something else instead) nothing runs and the answer ends there.
 */
export async function decide(turn: Turn, approved: ReadonlySet<string>, carry = true): Promise<void> {
  const pending = turn.answer.pending;
  if (!pending) throw new HttpError(409, "Nothing here is waiting for your OK.");
  const service = provider(turn);
  const results = { ...pending.results };
  const changes = turn.answer.changes.map((c) => ({ ...c }));
  for (const call of pending.calls) {
    if (results[call.id]) continue;
    const change = changes.find((c) => c.id === call.id);
    if (carry && approved.has(call.id)) {
      // Kept to looking since it asked (the switch for everyone, or the person's role): nothing runs.
      const run = turn.readOnly ? { ok: false, text: COMPANY_LOOK_ONLY } : await step(turn, call, APPROVED);
      results[call.id] = run;
      if (change) Object.assign(change, run.ok ? { state: "done" } : { state: "failed", note: run.text.slice(0, 300) });
    } else {
      results[call.id] = { ok: true, text: carry ? SKIPPED : MOVED_ON };
      if (change) change.state = "skipped";
    }
  }
  turn.answer.transcript.push(...service.results(pending.calls.map((c) => ({ id: c.id, ...results[c.id]! }))));
  await save(turn, { changes, pending: null, state: carry ? "working" : "done" });
  if (carry) await carryOn(turn);
}

async function finish(turn: Turn, state: "done") {
  turn.answer.text = turn.answer.text.trim();
  await save(turn, { state, pending: null });
  turn.emit({ type: "done", answer: messageView(turn.answer) });
}

async function fail(turn: Turn, message: string) {
  turn.answer.text = turn.answer.text.trim();
  await save(turn, { state: "failed", pending: null }).catch((error) => reportError(error, { feature: "assistant_chat" }));
  turn.emit({ type: "error", message });
  turn.emit({ type: "done", answer: messageView(turn.answer) });
}

/** What a problem with the AI service says to the person. */
function problemWords(error: unknown, model: ChatModel): string {
  if (error instanceof HttpError) return error.message;
  if (error instanceof Anthropic.AuthenticationError) return "The Claude key on the Apps page didn't work. Check that it was copied correctly.";
  if (error instanceof Anthropic.PermissionDeniedError || error instanceof Anthropic.NotFoundError) return `The Claude key can't use ${model.name}. Pick another model.`;
  if (error instanceof Anthropic.RateLimitError) return BUSY;
  if (error instanceof Anthropic.APIError) return HAD_A_PROBLEM;
  if (error instanceof OpenAiProblem) {
    if (error.kind === "key") return "The OpenAI key on the Apps page didn't work. Check that it was copied correctly.";
    if (error.kind === "model") return `The OpenAI key can't use ${model.name}. Pick another model.`;
    if (error.kind === "usage_limit") return "The OpenAI key is out of credit or over its spending limit.";
    if (error.kind === "busy") return BUSY;
    if (error.kind === "declined") return DECLINED;
    if (error.kind === "cut_off") return CUT_OFF;
    if (error.kind === "timeout") return "The AI took too long to answer. Try again.";
    return HAD_A_PROBLEM;
  }
  reportError(error, { feature: "assistant_chat" });
  return HAD_A_PROBLEM;
}

// ---------------------------------------------------------------------------------------------
// The services' own shapes
// ---------------------------------------------------------------------------------------------

interface StepResult {
  /** What to add to the transcript, as the service sent it. */
  entries: unknown[];
  calls: Call[];
  stop: "end" | "tools" | "refused" | "cut_off";
}

interface Provider {
  /** `think` takes what it thought (a new block of it, or more of the last) and how many more milliseconds it thought for. */
  step(turn: Turn, messages: unknown[], write: (text: string, newBlock: boolean) => void, think: (text: string, newBlock: boolean, ms: number) => void): Promise<StepResult>;
  results(results: Array<{ id: string } & ToolRun>): unknown[];
  user(text: string): unknown;
  note(text: string): unknown;
  said(text: string): unknown;
}

const provider = (turn: Turn): Provider => (turn.model.service === "chatgpt" ? OPENAI : CLAUDE);

/**
 * The conversation before this answer, as the service takes it: each question with its note, then
 * the answer it's carrying on from. An earlier answer by the same service goes back exactly as it was
 * (tool calls and all); one by the other service, or one that failed, goes back as its words.
 */
function conversation(service: Provider, rows: MessageRow[]): unknown[] {
  const out: unknown[] = [];
  const questions = rows.filter((r) => r.role === "user");
  questions.forEach((q, i) => {
    out.push(service.user(q.text));
    if (q.note) out.push(service.note(q.note));
    if (i === questions.length - 1) return;
    const answer = rows.find((r) => r.reply_to === q.id && r.current);
    const same = answer && answer.state === "done" && answer.transcript.length && (service === OPENAI) === (serviceOf(answer.model) === "chatgpt");
    if (same) out.push(...answer.transcript);
    else out.push(service.said(answer?.text || "(No answer.)"));
  });
  return out;
}

const EFFORT: Record<ChatThinking, "low" | "medium" | "high"> = { off: "low", standard: "medium", extended: "high" };

let claudeTools: Anthropic.Beta.BetaTool[] | null = null;

const CLAUDE: Provider = {
  async step(turn, messages, write, think) {
    const client = new Anthropic({ apiKey: turn.services.claude!.apiKey, baseURL: claudeApi(turn.env), maxRetries: 2 });
    claudeTools ??= chatToolDefs().map((d) => ({ name: d.name, description: d.description, input_schema: d.schema as Anthropic.Beta.BetaTool.InputSchema }));
    const stream = client.beta.messages.stream({
      model: turn.model.id,
      max_tokens: 32_000,
      system: SYSTEM,
      tools: claudeTools,
      messages: messages as Anthropic.Beta.BetaMessageParam[],
      output_config: { effort: EFFORT[turn.thinking] },
      // A saved chat goes back with the thinking of its earlier answers, which Claude ties to the
      // instructions, tools and messages it was written under. A release that rewords a tool, or an
      // answer that was asked again, changes those: that thinking is then left out rather than the
      // whole ask refused. Its thinking comes summarized, for the page to show folded.
      thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } } as Anthropic.Beta.BetaThinkingConfigParam,
      // The tools, the instructions and the conversation so far are read from the cache on the next ask.
      cache_control: { type: "ephemeral" },
      // If a request is declined, the API retries it on Anthropic's recommended fallback model.
      betas: ["server-side-fallback-2026-07-01", "thinking-binding-controls-2026-08-01"],
      fallbacks: "default",
    });
    let fresh = false;
    // The thinking block under way: when it began, and whether any of it has been told yet.
    let thinking: { at: number; told: boolean } | null = null;
    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "text") fresh = true;
      else if (event.type === "content_block_start" && event.content_block.type === "thinking") thinking = { at: Date.now(), told: false };
      else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        write(event.delta.text, fresh);
        fresh = false;
      } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta" && thinking) {
        think(event.delta.thinking, !thinking.told, 0);
        thinking.told = true;
      } else if (event.type === "content_block_stop" && thinking) {
        think("", false, Date.now() - thinking.at);
        thinking = null;
      }
    }
    const message = await stream.finalMessage();
    await recordAiUse(turn.admin, turn.ctx, message.model, claudeTokens(message.usage));
    const calls = message.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : []));
    return {
      entries: [{ role: "assistant", content: message.content }],
      calls,
      stop: message.stop_reason === "refusal" ? "refused" : message.stop_reason === "max_tokens" ? "cut_off" : calls.length ? "tools" : "end",
    };
  },
  results: (results) => [{ role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.text, ...(r.ok ? {} : { is_error: true }) })) }],
  user: (text) => ({ role: "user", content: text }),
  // Said after the question, as the operator: it doesn't change what's cached before it.
  note: (text) => ({ role: "system", content: text }),
  said: (text) => ({ role: "assistant", content: text }),
};

let openaiTools: unknown[] | null = null;

interface OpenAiItem {
  type?: string;
  id?: string;
  role?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  /** A reasoning item's summary. */
  summary?: Array<{ type?: string; text?: string }>;
}

const OPENAI: Provider = {
  async step(turn, input, write, think) {
    const { apiKey, settings } = turn.services.chatgpt!;
    openaiTools ??= chatToolDefs().map((d) => ({ type: "function", name: d.name, description: d.description, parameters: d.schema, strict: false }));
    const body = (effort: string | null, summary = true) => ({
      model: turn.model.id,
      instructions: SYSTEM,
      input,
      tools: openaiTools,
      store: false,
      max_output_tokens: 32_000,
      // A reasoning model's reasoning goes back with the conversation, sealed, since OpenAI keeps none of it.
      // Its reasoning summed up too, for the page to show folded.
      ...(effort ? { reasoning: { effort, ...(summary ? { summary: "auto" } : {}) }, include: ["reasoning.encrypted_content"] } : {}),
    });
    const effort = settings.no_effort?.includes(turn.model.id) ? null : EFFORT[turn.thinking];
    const unsupported = (error: unknown, param: RegExp) => error instanceof OpenAiProblem && error.kind === "unsupported" && param.test(error.param ?? "");
    const began = Date.now();
    let answer: unknown;
    try {
      answer = await respondWithKey(turn.env, apiKey, body(effort), 180_000);
    } catch (error) {
      // No summary for this model or organization (OpenAI asks some to verify first): ask again without one.
      if (effort && unsupported(error, /^reasoning\.summary/)) answer = await respondWithKey(turn.env, apiKey, body(effort, false), 180_000).catch((again: unknown) => {
        if (!unsupported(again, /^(reasoning|include)/)) throw again;
        return respondWithKey(turn.env, apiKey, body(null), 180_000);
      });
      // A model that doesn't reason turns the reasoning fields down: ask it again without them.
      else if (effort && unsupported(error, /^(reasoning|include)/)) answer = await respondWithKey(turn.env, apiKey, body(null), 180_000);
      else throw error;
    }
    const response = answer as { status?: string; model?: string; usage?: OpenAiUsage; incomplete_details?: { reason?: string } | null; output?: OpenAiItem[] } | null;
    // Not streamed, so how long it thought is the wait, in the share of what it wrote that was reasoning.
    const reasoned = response?.usage?.output_tokens_details?.reasoning_tokens ?? 0;
    const wrote = response?.usage?.output_tokens ?? 0;
    const summaries = (response?.output ?? []).filter((item) => item.type === "reasoning").map((item) => (item.summary ?? []).map((s) => s.text ?? "").filter(Boolean).join("\n\n")).filter(Boolean);
    if (reasoned > 0 && wrote > 0) {
      summaries.forEach((text) => think(text, true, 0));
      think("", false, Math.round(((Date.now() - began) * Math.min(reasoned, wrote)) / wrote));
    }
    await recordAiUse(turn.admin, turn.ctx, response?.model ?? turn.model.id, openAiTokens(response?.usage));
    if (response?.status === "failed") throw new OpenAiProblem("error", 200);
    const output = response?.output ?? [];
    const text = output
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text")
      .map((part) => part.text ?? "")
      .join("");
    if (text) write(text, true);
    const calls = output.flatMap((item) => {
      if (item.type !== "function_call" || !item.call_id || !item.name) return [];
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(item.arguments || "{}");
      } catch {
        parsed = {};
      }
      return [{ id: item.call_id, name: item.name, input: parsed }];
    });
    const refused = output.some((item) => item.type === "message" && item.content?.some((p) => p.type === "refusal")) && !text;
    const incomplete = response?.status === "incomplete" ? response.incomplete_details?.reason : null;
    return {
      // Nothing is kept at OpenAI (store: false), so the items go back without their ids; reasoning carries its own.
      entries: output.map((item) => (item.type === "reasoning" ? item : { ...item, id: undefined })),
      calls,
      stop: refused || incomplete === "content_filter" ? "refused" : incomplete ? "cut_off" : calls.length ? "tools" : "end",
    };
  },
  results: (results) => results.map((r) => ({ type: "function_call_output", call_id: r.id, output: r.text })),
  user: (text) => ({ role: "user", content: text }),
  note: (text) => ({ role: "developer", content: text }),
  said: (text) => ({ role: "assistant", content: text }),
};

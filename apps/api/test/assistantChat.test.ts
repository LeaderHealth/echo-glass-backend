import type { ChatEvent } from "@crewtavo/core/assistantChat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";

// Claude is scripted: each request takes the next of `replies` and keeps what it was sent. The tools
// are two stand-ins, one that looks something up and one that changes something.
type Block = Record<string, unknown>;
const state = vi.hoisted(() => ({
  replies: [] as Array<{ content: Block[]; stop_reason: string }>,
  requests: [] as Array<Record<string, any>>,
  ran: [] as Array<{ tool: string; args: unknown; access: unknown }>,
  saved: [] as Array<Record<string, unknown>>,
  logged: [] as Array<Record<string, unknown>>,
  used: [] as Array<Record<string, unknown>>,
}));
vi.mock("@anthropic-ai/sdk", async (original) => {
  const real = (await original()) as { default: new (o: unknown) => object };
  class Scripted extends real.default {
    constructor(options: unknown) {
      super(options);
      (this as unknown as { beta: unknown }).beta = {
        messages: {
          stream: (params: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
            state.requests.push(structuredClone(params));
            const message = { id: "msg", type: "message", role: "assistant", ...state.replies.shift()! };
            const events = message.content.flatMap((block, index): Block[] =>
              block.type === "text"
                ? [
                    { type: "content_block_start", index, content_block: { type: "text", text: "" } },
                    { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
                  ]
                : block.type === "thinking"
                  ? [
                      { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
                      { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } },
                      { type: "content_block_stop", index },
                    ]
                  : [{ type: "content_block_start", index, content_block: block }],
            );
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: "message_start", message: { model: params.model, usage: { input_tokens: 900, output_tokens: 1 } } };
                for (const event of events) {
                  yield event;
                  // As the SDK does when the request is aborted partway.
                  if (options?.signal?.aborted) throw new Error("Request was aborted.");
                }
              },
              finalMessage: async () => message,
            };
          },
        },
      };
    }
  }
  return { ...real, default: Scripted };
});
vi.mock("../src/assistant-tools", async () => {
  const { z } = await import("zod");
  return {
    TOOLS: {
      list_jobs: { description: "List jobs", input: z.object({ status: z.string().optional() }), run: async (ctx: { access: unknown }, args: unknown) => (state.ran.push({ tool: "list_jobs", args, access: ctx.access }), [{ id: "j1", title: "Smith roof repair" }]) },
      add_note: { description: "Add a note", area: "records", input: z.object({ text: z.string() }), run: async (ctx: { access: unknown }, args: unknown) => (state.ran.push({ tool: "add_note", args, access: ctx.access }), { id: "n1" }) },
      send_quote: { description: "Send a quote", area: "quotes", input: z.object({ quote_id: z.string() }), run: async (ctx: { access: unknown }, args: unknown) => (state.ran.push({ tool: "send_quote", args, access: ctx.access }), { sent: 1 }) },
      create_invoice: { description: "Make an invoice", area: "invoices", input: z.object({ job_id: z.string() }), run: async (ctx: { access: unknown }, args: unknown) => (state.ran.push({ tool: "create_invoice", args, access: ctx.access }), { id: "i1" }) },
    },
  };
});
const { carryOn, decide } = await import("../src/services/assistantChat");
type Turn = Parameters<typeof carryOn>[0];
type Row = Turn["answer"];

const admin = {
  from: (table: string) => ({
    update: (fields: Record<string, unknown>) => ({ eq: async () => (state.saved.push(structuredClone(fields)), { error: null }) }),
    insert: async (row: Record<string, unknown>) => (table === "assistant_calls" && state.logged.push(row), table === "ai_usage" && state.used.push(row), { error: null }),
  }),
};

const row = (fields: Partial<Row>): Row => ({
  id: "a1",
  chat_id: "c1",
  role: "assistant",
  reply_to: "q1",
  current: true,
  text: "",
  files: [],
  context: null,
  note: null,
  steps: [],
  changes: [],
  thought: null,
  state: "working",
  model: "claude-sonnet-5-5",
  transcript: [],
  pending: null,
  created_at: "2026-12-03T15:00:00Z",
  ...fields,
});

function turn(level: Turn["access"]["level"], events: ChatEvent[], answer = row({})): Turn {
  return {
    env: {} as Env,
    admin: admin as unknown as Turn["admin"],
    ctx: { userId: "u1", companyId: "co1", access: null } as unknown as Turn["ctx"],
    access: { level, areas: [] },
    readOnly: false,
    model: { id: "claude-sonnet-5-5", service: "claude", name: "Sonnet 5.5", about: "" },
    thinking: "standard",
    services: { claude: { apiKey: "key" }, chatgpt: null, openrouter: null, preferred: "claude", ollama: null, only: null, aliases: [], plan: null },
    history: [row({ id: "q1", role: "user", reply_to: null, text: "Note that Smith wants gutters", note: "It's Thursday." })],
    answer,
    emit: (event) => events.push(event),
  };
}

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });

beforeEach(() => {
  state.replies = [];
  state.requests = [];
  state.ran = [];
  state.saved = [];
  state.logged = [];
  state.used = [];
});

describe("stopping an answer", () => {
  /** A turn the person stops when the page hears `when`. */
  function stoppable(level: Turn["access"]["level"], when: (event: ChatEvent) => boolean, answer = row({})) {
    const events: ChatEvent[] = [];
    const stop = new AbortController();
    const t = turn(level, events, answer);
    t.stopped = stop.signal;
    t.emit = (event) => (events.push(event), when(event) && stop.abort());
    return { t, events };
  }

  it("among its changes runs no more of them, leaves none waiting, and asks the AI nothing more", async () => {
    state.replies = [
      { content: [toolUse("t1", "add_note", { text: "One", change_summary: "Add a note: One" }), toolUse("t2", "add_note", { text: "Two", change_summary: "Add a note: Two" }), toolUse("t3", "send_quote", { quote_id: "q", change_summary: "Send the quote" })], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Never asked for." }], stop_reason: "end_turn" },
    ];
    const { t, events } = stoppable("changes", (e) => e.type === "step");
    await carryOn(t);
    expect(state.ran.map((r) => r.args)).toEqual([{ text: "One" }]);
    expect(state.requests).toHaveLength(1);
    expect(t.answer).toMatchObject({ state: "done", pending: null, changes: [], text: "_Stopped._" });
    // The AI's record says which calls didn't run, so the chat can carry on from it.
    const results = (t.answer.transcript.at(-1) as { content: Array<{ tool_use_id: string; is_error?: boolean; content: string }> }).content;
    expect(results.map((r) => [r.tool_use_id, r.is_error ?? false])).toEqual([["t1", false], ["t2", true], ["t3", true]]);
    expect(results[1]!.content).toMatch(/stopped the answer/);
    expect(events.at(-1)).toMatchObject({ type: "done", answer: { state: "done" } });
  });

  it("while it's writing keeps what it had said, as its words, and writes down what that cost", async () => {
    state.replies = [{ content: [{ type: "text", text: "Smith's job is" }, { type: "text", text: "never said" }], stop_reason: "end_turn" }];
    const { t } = stoppable("ask", (e) => e.type === "text");
    await carryOn(t);
    expect(t.answer).toMatchObject({ state: "done", text: "Smith's job is\n\n_Stopped._" });
    expect(t.answer.transcript).toEqual([{ role: "assistant", content: "Smith's job is" }]);
    expect(state.used).toEqual([expect.objectContaining({ model: "claude-sonnet-5-5", input_tokens: 900, output_tokens: 4 })]);
  });

  it("while OK'd changes are being made stops at the one under way", async () => {
    const calls = [toolUse("t1", "add_note", { text: "One" }), toolUse("t2", "add_note", { text: "Two" })].map(({ id, name, input }) => ({ id, name, input }));
    const change = (id: string) => ({ id, tool: "add_note", label: "Add a note", summary: "Add a note", details: [], state: "waiting" as const });
    const { t } = stoppable("ask", (e) => e.type === "step", row({ state: "waiting", transcript: [{ role: "assistant", content: calls.map((c) => ({ type: "tool_use", ...c })) }], pending: { calls, results: {} }, changes: [change("t1"), change("t2")] }));
    await decide(t, new Set(["t1", "t2"]));
    expect(state.ran.map((r) => r.args)).toEqual([{ text: "One" }]);
    expect(t.answer.changes.map((c) => c.state)).toEqual(["done", "skipped"]);
    expect(state.requests).toHaveLength(0);
    expect(t.answer).toMatchObject({ state: "done", text: "_Stopped._" });
  });
});

describe("an OK given once the AI budget is used up", () => {
  it("still makes the change, and ends there without asking the AI anything more", async () => {
    const calls = [toolUse("t1", "add_note", { text: "One" }), toolUse("t2", "add_note", { text: "Two" })].map(({ id, name, input }) => ({ id, name, input }));
    const change = (id: string) => ({ id, tool: "add_note", label: "Add a note", summary: "Add a note", details: [], state: "waiting" as const });
    const events: ChatEvent[] = [];
    const t = turn("ask", events, row({ state: "waiting", text: "I'll add both.", transcript: [{ role: "assistant", content: calls.map((c) => ({ type: "tool_use", ...c })) }], pending: { calls, results: {} }, changes: [change("t1"), change("t2")] }));
    t.spent = "Your AI budget for this month is used up.";
    await decide(t, new Set(["t1"]));
    expect(state.ran.map((r) => r.args)).toEqual([{ text: "One" }]);
    expect(t.answer.changes.map((c) => c.state)).toEqual(["done", "skipped"]);
    expect(state.requests).toHaveLength(0);
    expect(t.answer).toMatchObject({ state: "done", pending: null, text: "I'll add both.\n\n_Your AI budget for this month is used up._" });
    expect(events.at(-1)).toMatchObject({ type: "done", answer: { state: "done" } });
  });
});

describe("the AI chat answering", () => {
  it("keeps what it thought, summed up, and for how long, to show folded", async () => {
    state.replies = [
      { content: [{ type: "thinking", thinking: "Smith is the roof job." }, toolUse("t1", "list_jobs", {})], stop_reason: "tool_use" },
      { content: [{ type: "thinking", thinking: "Found it." }, { type: "text", text: "Smith's job is the roof." }], stop_reason: "end_turn" },
    ];
    const events: ChatEvent[] = [];
    const t = turn("ask", events);
    await carryOn(t);
    expect(state.requests[0]!.thinking).toMatchObject({ type: "adaptive", display: "summarized" });
    expect(t.answer.thought?.text).toBe("Smith is the roof job.\n\nFound it.");
    expect(t.answer.thought?.ms).toBeGreaterThanOrEqual(0);
    expect(events.flatMap((e) => (e.type === "thinking" && e.text ? [e.text] : []))).toEqual(["Smith is the roof job.", "\n\nFound it."]);
    expect(state.saved.at(-1)!.thought).toEqual(t.answer.thought);
    const done = events.at(-1) as Extract<ChatEvent, { type: "done" }>;
    expect(done.answer.thought).toEqual(t.answer.thought);
  });

  it("looks things up straight away, waits for an OK on a change, then carries on from it", async () => {
    state.replies = [
      { content: [toolUse("t1", "list_jobs", {})], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Found it." }, toolUse("t2", "add_note", { text: "Wants gutters", change_summary: "Add a note to Smith: wants gutters" })], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Done: the note is on Smith." }], stop_reason: "end_turn" },
    ];
    const events: ChatEvent[] = [];
    const t = turn("ask", events);
    await carryOn(t);

    // The question goes with its note, as the operator, and the tools and conversation are cached.
    expect(state.requests[0]!.messages).toEqual([
      { role: "user", content: "Note that Smith wants gutters" },
      { role: "system", content: "It's Thursday." },
    ]);
    expect(state.requests[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(state.requests[0]!.output_config).toEqual({ effort: "medium" });
    expect(state.ran.map((r) => r.tool)).toEqual(["list_jobs"]);
    expect(t.answer.state).toBe("waiting");
    expect(t.answer.changes).toEqual([
      { id: "t2", tool: "add_note", label: "Add a note", summary: "Add a note to Smith: wants gutters", details: [["Text", "Wants gutters"]], state: "waiting" },
    ]);
    expect(events.map((e) => e.type)).toEqual(["step", "text", "done"]);

    events.length = 0;
    await decide(t, new Set(["t2"]));
    // What the change said about itself isn't part of it.
    expect(state.ran[1]).toEqual({ tool: "add_note", args: { text: "Wants gutters" }, access: { level: "full", areas: [] } });
    expect(t.answer.changes[0]!.state).toBe("done");
    expect(t.answer.state).toBe("done");
    expect(t.answer.text).toBe("Found it.\n\nDone: the note is on Smith.");
    // The conversation went back exactly as it was, each call answered.
    const last = state.requests[2]!.messages as Array<{ role: string; content: unknown }>;
    expect(last.map((m) => m.role)).toEqual(["user", "system", "assistant", "user", "assistant", "user"]);
    expect(last[5]!.content).toEqual([{ type: "tool_result", tool_use_id: "t2", content: '{"id":"n1"}' }]);
    expect(state.logged.map((l) => [l.tool, l.ok, l.oauth_client])).toEqual([
      ["list_jobs", true, "crewtavo"],
      ["add_note", true, "crewtavo"],
    ]);
    expect(events.map((e) => e.type)).toEqual(["step", "text", "done"]);
  });

  it("makes changes on its own at Make changes, but still asks about money", async () => {
    state.replies = [{ content: [toolUse("t1", "add_note", { text: "Hi", change_summary: "x" }), toolUse("t2", "create_invoice", { job_id: "j1", change_summary: "Invoice Smith" })], stop_reason: "tool_use" }];
    const t = turn("changes", []);
    await carryOn(t);
    expect(state.ran).toEqual([{ tool: "add_note", args: { text: "Hi" }, access: { level: "full_no_money", areas: [] } }]);
    expect(t.answer.changes.map((c) => c.id)).toEqual(["t2"]);

    // Skipped: it's told the invoice wasn't made, alongside the note that was, in one reply.
    state.replies = [{ content: [{ type: "text", text: "OK, no invoice." }], stop_reason: "end_turn" }];
    await decide(t, new Set());
    expect(state.ran).toHaveLength(1);
    expect(t.answer.changes[0]!.state).toBe("skipped");
    const results = (state.requests[1]!.messages as Array<{ content: unknown }>).at(-1)!.content as Array<Record<string, unknown>>;
    expect(results.map((r) => [r.tool_use_id, r.content])).toEqual([
      ["t1", '{"id":"n1"}'],
      ["t2", "The person chose not to make this change, so it wasn't made."],
    ]);
  });

  it("sends at Full access without asking, but asks before sending a quote at Make changes", async () => {
    state.replies = [
      { content: [toolUse("t1", "create_invoice", { job_id: "j1", change_summary: "Invoice Smith" }), toolUse("t2", "send_quote", { quote_id: "q9", change_summary: "Send quote #9 to Smith" })], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Invoiced and sent." }], stop_reason: "end_turn" },
    ];
    const t = turn("full", []);
    await carryOn(t);
    expect(state.ran.map((r) => r.tool)).toEqual(["create_invoice", "send_quote"]);
    expect(t.answer.state).toBe("done");

    state.replies = [{ content: [toolUse("t3", "send_quote", { quote_id: "q9", change_summary: "Send quote #9 to Smith" })], stop_reason: "tool_use" }];
    const changes = turn("changes", []);
    await carryOn(changes);
    expect(changes.answer.state).toBe("waiting");
    expect(changes.answer.changes.map((c) => c.tool)).toEqual(["send_quote"]);
    // Thinking from an earlier answer that no longer fits is left out rather than the ask refused.
    expect(state.requests[0]!.thinking).toEqual({ type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    expect(state.requests[0]!.betas).toContain("thinking-binding-controls-2026-08-01");
  });

  it("makes nothing of an OK given after the company kept AI to looking", async () => {
    state.replies = [
      { content: [toolUse("t1", "add_note", { text: "Hi", change_summary: "x" })], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "I can only look things up here now." }], stop_reason: "end_turn" },
    ];
    const t = turn("ask", []);
    await carryOn(t);
    t.readOnly = true;
    await decide(t, new Set(["t1"]));
    expect(state.ran).toEqual([]);
    expect(t.answer.changes[0]).toMatchObject({ state: "failed" });
    expect(t.answer.changes[0]!.note).toContain("only look things up");
    const results = (state.requests[1]!.messages as Array<{ content: unknown }>).at(-1)!.content as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ tool_use_id: "t1", is_error: true });
  });

  it("changes nothing at Look only, and tells the AI why", async () => {
    state.replies = [
      { content: [toolUse("t1", "add_note", { text: "Hi", change_summary: "x" })], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "I can't in Look only." }], stop_reason: "end_turn" },
    ];
    const t = turn("read", []);
    await carryOn(t);
    expect(state.ran).toEqual([]);
    const results = (state.requests[1]!.messages as Array<{ content: unknown }>).at(-1)!.content as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ tool_use_id: "t1", is_error: true });
    expect(String(results[0]!.content)).toContain("Look only is on");
    expect(t.answer.state).toBe("done");
  });

  it("closes a change nobody OK'd when the person asks something else", async () => {
    state.replies = [{ content: [toolUse("t1", "add_note", { text: "Hi", change_summary: "x" })], stop_reason: "tool_use" }];
    const t = turn("ask", []);
    await carryOn(t);
    await decide(t, new Set(["t1"]), false);
    expect(state.ran).toEqual([]);
    expect(state.requests).toHaveLength(1);
    expect(t.answer.state).toBe("done");
    expect((t.answer.transcript.at(-1) as { content: Array<Record<string, unknown>> }).content[0]!.content).toContain("asked something else");
  });

  it("says so when the AI declines", async () => {
    state.replies = [{ content: [{ type: "text", text: "" }], stop_reason: "refusal" }];
    const events: ChatEvent[] = [];
    const t = turn("ask", events);
    await carryOn(t);
    expect(t.answer.state).toBe("failed");
    expect(events.find((e) => e.type === "error")).toEqual({ type: "error", message: "The AI declined that request. Try rephrasing it." });
  });
});

import { chatAliases, type ChatEvent } from "@crewtavo/core/assistantChat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { forgetOpenRouterModels, openRouterModels, routerModel, type RouterModel } from "../src/integrations/openrouter";

// OpenRouter is scripted: each chat request takes the next of `replies` and keeps what it was sent.
const state = vi.hoisted(() => ({
  replies: [] as Array<{ status?: number; body: unknown }>,
  requests: [] as Array<Record<string, any>>,
  ran: [] as Array<{ tool: string; args: unknown }>,
  used: [] as Array<Record<string, unknown>>,
}));
vi.mock("../src/assistant-tools", async () => {
  const { z } = await import("zod");
  return {
    TOOLS: {
      list_jobs: { description: "List jobs", input: z.object({ status: z.string().optional() }), run: async (_ctx: unknown, args: unknown) => (state.ran.push({ tool: "list_jobs", args }), [{ id: "j1", title: "Smith roof repair" }]) },
      add_note: { description: "Add a note", area: "records", input: z.object({ text: z.string() }), run: async (_ctx: unknown, args: unknown) => (state.ran.push({ tool: "add_note", args }), { id: "n1" }) },
    },
  };
});
const { browsableModels, carryOn, chatModelFor, chatModels, routerMessages, serviceOf } = await import("../src/services/assistantChat");
type Turn = Parameters<typeof carryOn>[0];
type Row = Turn["answer"];

const admin = {
  from: (table: string) => ({
    update: () => ({ eq: async () => ({ error: null }) }),
    insert: async (row: Record<string, unknown>) => (table === "ai_usage" && state.used.push(row), { error: null }),
  }),
};
const row = (fields: Partial<Row>): Row => ({ id: "a1", chat_id: "c1", role: "assistant", reply_to: "q1", current: true, text: "", context: null, files: [], note: null, steps: [], changes: [], thought: null, state: "working", model: "acme/quick-1", transcript: [], pending: null, created_at: "2026-12-03T15:00:00Z", ...fields });
const QUICK: RouterModel = { id: "acme/quick-1", name: "Quick 1", maker: "Acme", context: 200_000, price: { in: 1, out: 4 }, efforts: ["minimal", "high"], photos: true, files: false };
const PLAIN: RouterModel = { id: "other/plain:free", name: "Plain (free)", maker: "Other", context: 32_000, price: { in: 0, out: 0 }, efforts: null, photos: false, files: false };

function turn(events: ChatEvent[], fields: Partial<Turn> = {}): Turn {
  return {
    env: {} as Env,
    admin: admin as unknown as Turn["admin"],
    ctx: { userId: "u1", companyId: "co1", access: null } as unknown as Turn["ctx"],
    access: { level: "ask", areas: [] },
    readOnly: false,
    model: { id: "acme/quick-1", service: "openrouter", name: "Quick 1", about: "" },
    thinking: "standard",
    services: { claude: null, chatgpt: null, openrouter: { apiKey: "or-key", models: [QUICK, PLAIN] }, preferred: "chatgpt", ollama: null, only: null, aliases: [], plan: null },
    history: [row({ id: "q1", role: "user", reply_to: null, text: "What's open for Smith?", note: "It's Thursday." })],
    answer: row({}),
    emit: (event) => events.push(event),
    ...fields,
  };
}

beforeEach(() => {
  state.replies = [];
  state.requests = [];
  state.ran = [];
  state.used = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string; headers: Record<string, string> }) => {
    state.requests.push({ url, key: init.headers.Authorization, ...JSON.parse(init.body) });
    const { status = 200, body } = state.replies.shift()!;
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the AI chat on an OpenRouter model", () => {
  it("looks something up and answers, sending its own turn back as it came, and writes down what OpenRouter charged", async () => {
    const call = { id: "call_1", type: "function", function: { name: "list_jobs", arguments: '{"status":"open"}' } };
    state.replies = [
      { body: { model: "acme/quick-1", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, reasoning: "Smith's jobs first.", reasoning_details: [{ type: "reasoning.text", text: "Smith's jobs first." }], tool_calls: [call] } }], usage: { prompt_tokens: 1000, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 20 }, cost: 0.0123 } } },
      { body: { model: "acme/quick-1", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "One job is open: Smith roof repair." } }], usage: { prompt_tokens: 1100, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 1000 } } } },
    ];
    const events: ChatEvent[] = [];
    const t = turn(events);
    await carryOn(t);

    const [first, second] = state.requests;
    expect(first!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(first!.key).toBe("Bearer or-key");
    expect(first!.model).toBe("acme/quick-1");
    // Standard thinking is "medium"; this model takes minimal or high, so the nearest it has.
    expect(first!.reasoning).toEqual({ effort: "high" });
    expect(first!.tools[0]).toMatchObject({ type: "function", function: { name: "list_jobs" } });
    // The note rides inside the question, so every maker's model takes the conversation.
    expect(first!.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(first!.messages[1].content).toBe("What's open for Smith?\n\n<crewtavo_note>\nIt's Thursday.\n</crewtavo_note>");
    expect(second!.messages.slice(2)).toEqual([
      { role: "assistant", content: null, tool_calls: [call], reasoning_details: [{ type: "reasoning.text", text: "Smith's jobs first." }] },
      { role: "tool", tool_call_id: "call_1", content: expect.stringContaining("Smith roof repair") },
    ]);

    expect(state.ran).toEqual([{ tool: "list_jobs", args: { status: "open" } }]);
    expect(t.answer).toMatchObject({ state: "done", text: "One job is open: Smith roof repair.", thought: { text: "Smith's jobs first." } });
    // Its own figure where it gives one; else the model's list price for what was read and written.
    expect(state.used.map((u) => [u.model, u.cost_usd])).toEqual([["acme/quick-1", 0.0123], ["acme/quick-1", (1100 * 1 + 12 * 4) / 1_000_000]]);
    expect(state.used[1]).toMatchObject({ input_tokens: 100, cached_tokens: 1000, output_tokens: 12 });
  });

  it("asks a model that doesn't reason for none, and waits for an OK before a change", async () => {
    state.replies = [{ body: { choices: [{ finish_reason: "tool_calls", message: { content: "I'll note that.", tool_calls: [{ id: "c9", type: "function", function: { name: "add_note", arguments: '{"text":"Gutters","change_summary":"Add a note"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 } } }];
    const t = turn([], { model: { id: "other/plain:free", service: "openrouter", name: "Plain (free)", about: "" } });
    await carryOn(t);
    expect(state.requests[0]).not.toHaveProperty("reasoning");
    expect(state.ran).toEqual([]);
    expect(t.answer).toMatchObject({ state: "waiting", changes: [{ id: "c9", tool: "add_note", state: "waiting" }] });
  });

  it("says what's wrong in the person's terms: no credit, a key that stopped working, a model that's down", async () => {
    const said = async (reply: { status?: number; body: unknown }) => {
      state.replies = [reply];
      const events: ChatEvent[] = [];
      await carryOn(turn(events));
      return (events.find((e) => e.type === "error") as { message: string }).message;
    };
    expect(await said({ status: 402, body: { error: { code: 402, message: "Insufficient credits" } } })).toMatch(/out of credit/);
    expect(await said({ status: 401, body: { error: { code: 401 } } })).toMatch(/OpenRouter key on the Apps page didn't work/);
    // A model's own failure comes inside a 200.
    expect(await said({ body: { choices: [{ finish_reason: "error", error: { code: 502, message: "Provider disconnected" }, message: { content: "" } }] } })).toMatch(/Quick 1 isn't answering through OpenRouter/);
  });

  it("runs none of the calls in an answer that was cut off partway", async () => {
    state.replies = [{ body: { choices: [{ finish_reason: "length", message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "add_note", arguments: '{"text":"Gut' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } }];
    const events: ChatEvent[] = [];
    const t = turn(events);
    await carryOn(t);
    expect(state.ran).toEqual([]);
    expect(t.answer.changes).toEqual([]);
    // As with the other services: it ends there, saying it was cut off.
    expect(t.answer.pending).toBeNull();
    expect(events.some((e) => e.type === "error") || /cut off|too long|ran out/i.test(t.answer.text)).toBe(true);
  });

  it("counts what a stopped answer was sent against the person's budget, at the model's list price", async () => {
    const stopping = new AbortController();
    vi.stubGlobal("fetch", async (_url: string, init: { body: string; signal: AbortSignal }) => {
      state.requests.push(JSON.parse(init.body));
      stopping.abort();
      throw init.signal.reason ?? new DOMException("Stopped", "AbortError");
    });
    const t = turn([], { stopped: stopping.signal });
    await carryOn(t);
    expect(state.used).toHaveLength(1);
    const used = state.used[0]!;
    expect(used).toMatchObject({ model: "acme/quick-1", cached_tokens: 0, output_tokens: 0 });
    // About four characters a token of what was sent, at $1 a million.
    expect(used.input_tokens).toBe(Math.ceil(JSON.stringify(state.requests[0]).length / 4));
    expect(used.cost_usd).toBeCloseTo((used.input_tokens as number) / 1_000_000, 12);
    expect(t.answer.text).toMatch(/Stopped/);
  });

  it("puts a note with no question before it in a message of its own", () => {
    expect(routerMessages([{ role: "assistant", content: "Hi" }, { role: "user", content: "Note", crewtavo_note: true }])).toEqual([{ role: "assistant", content: "Hi" }, { role: "user", content: "<crewtavo_note>\nNote\n</crewtavo_note>" }]);
  });
});

describe("OpenRouter's models", () => {
  it("offers the most used in the menu, takes any other of its models by id, and none without the app", () => {
    const env = {} as Env;
    const many = Array.from({ length: 9 }, (_, i): RouterModel => ({ ...QUICK, id: `acme/m${i}`, name: `M${i}` }));
    const services = { claude: { apiKey: "k" }, chatgpt: null, openrouter: { apiKey: "o", models: many }, preferred: "claude" as const, ollama: null, only: null, aliases: [], plan: null };
    const offered = chatModels(env, services);
    expect(offered.models.filter((m) => m.service === "openrouter").map((m) => m.id)).toEqual(["acme/m0", "acme/m1", "acme/m2", "acme/m3"]);
    expect(offered.model).toBe("claude-sonnet-5-5");
    expect(chatModelFor(env, services, "acme/m8")).toMatchObject({ id: "acme/m8", service: "openrouter", name: "M8", maker: "Acme", price: { in: 1, out: 4 } });
    expect(chatModelFor(env, services, "acme/unknown")).toBeNull();
    expect(chatModelFor(env, { ...services, openrouter: null }, "acme/m8")).toBeNull();
    // Its list couldn't be read: the ask goes on to OpenRouter, which knows its own models.
    expect(chatModelFor(env, { ...services, openrouter: { apiKey: "o", models: [] } }, "acme/m8")).toMatchObject({ id: "acme/m8", service: "openrouter" });
    // With OpenRouter alone, the chat starts on its most used model.
    expect(chatModels(env, { ...services, claude: null }).model).toBe("acme/m0");
    expect([serviceOf("acme/m8"), serviceOf("gpt-x"), serviceOf("claude-sonnet-5-5")]).toEqual(["openrouter", "chatgpt", "claude"]);
  });

  it("offers only the company's own names for models, and asks the real model behind each", () => {
    const env = {} as Env;
    const many = Array.from({ length: 9 }, (_, i): RouterModel => ({ ...QUICK, id: `acme/m${i}`, name: `M${i}` }));
    const aliases = [
      { key: "tavo", name: "Echo Assistant", about: "For most things", model: "claude-sonnet-5-5" },
      { key: "deep", name: "Echo Assistant Deep", about: "", model: "acme/m8" },
      { key: "gone", name: "Echo Assistant Old", about: "", model: "acme/retired" },
    ];
    const services = { claude: { apiKey: "k" }, chatgpt: null, openrouter: { apiKey: "o", models: many }, preferred: "claude" as const, ollama: null, only: ["claude-sonnet-5-5", "acme/m8", "acme/retired"], aliases, plan: null };
    const offered = chatModels(env, services);
    // A name whose model isn't there is left out; the first name is where everyone starts.
    expect(offered.models.map((m) => [m.id, m.name, m.target?.name])).toEqual([["alias:tavo", "Echo Assistant", "Sonnet 5.5"], ["alias:deep", "Echo Assistant Deep", "M8"]]);
    expect(offered.models[1]).not.toHaveProperty("maker");
    expect(offered.model).toBe("alias:tavo");
    expect(browsableModels(services)).toEqual([]);
    // What's asked and recorded is the real model, under the company's name for it.
    expect(chatModelFor(env, services, "alias:deep")).toMatchObject({ id: "acme/m8", service: "openrouter", name: "Echo Assistant Deep" });
    expect(chatModelFor(env, services, "alias:gone")).toBeNull();
    expect(chatModelFor(env, services, "claude-opus-5-5")).toBeNull();
    expect(chatAliases({ aliases: [{ key: "Bad Key", name: "X", model: "m" }, { key: "a", name: " ", model: "m" }, { key: "b", name: "B", model: "m", about: 3 }, { key: "b", name: "Again", model: "m" }] })).toEqual([{ key: "b", name: "B", about: "", model: "m" }]);
  });

  it("offers the person's own ChatGPT plan after the company's models, whatever the company chose for those", () => {
    const env = {} as Env;
    const plan = { person: { userId: "u1", companyId: "c1" }, models: [{ slug: "gpt-a", display_name: "GPT A" }, { slug: "gpt-b", display_name: "GPT B" }], model: "gpt-b", unsupported: [] };
    const aliases = [{ key: "tavo", name: "Echo Assistant", about: "", model: "claude-sonnet-5-5" }];
    const services = { claude: { apiKey: "k" }, chatgpt: null, openrouter: null, preferred: "claude" as const, ollama: null, only: ["claude-sonnet-5-5"], aliases, plan };
    const offered = chatModels(env, services);
    expect(offered.models.map((m) => [m.id, m.service, m.name])).toEqual([["alias:tavo", "claude", "Echo Assistant"], ["plan:gpt-a", "plan", "GPT A"], ["plan:gpt-b", "plan", "GPT B"]]);
    // The company's model is where everyone starts; the plan's model is picked first only with nothing of the company's.
    expect(offered.model).toBe("alias:tavo");
    expect(chatModels(env, { ...services, claude: null, aliases: [], only: null }).model).toBe("plan:gpt-b");
    // The company's list of models doesn't hold back the person's own plan; a model the plan doesn't list isn't offered.
    expect(chatModelFor(env, services, "plan:gpt-a")).toMatchObject({ id: "plan:gpt-a", service: "plan" });
    expect(chatModelFor(env, services, "plan:gpt-z")).toBeNull();
    expect(chatModelFor(env, { ...services, plan: null }, "plan:gpt-a")).toBeNull();
    expect([serviceOf("plan:gpt-a"), serviceOf("gpt-a")]).toEqual(["plan", "chatgpt"]);
  });

  it("reads a model from OpenRouter's list: maker and name, price per million, the efforts it takes", () => {
    const listed = { id: "acme/quick-1:free", name: "Acme: Quick 1 (free)", context_length: 200000, pricing: { prompt: "0.000001", completion: "0.000004" }, supported_parameters: ["tools", "reasoning"], reasoning: { supported_efforts: ["low", "high"] } };
    expect(routerModel(listed)).toEqual({ id: "acme/quick-1:free", name: "Quick 1 (free)", maker: "Acme", context: 200000, price: { in: 1, out: 4 }, efforts: ["low", "high"], photos: false, files: false });
    // What it can be shown: a photo, and a PDF it reads itself.
    expect(routerModel({ ...listed, architecture: { input_modalities: ["text", "image", "file"] } })).toMatchObject({ photos: true, files: true });
    expect(routerModel({ ...listed, name: "Quick", reasoning: null, supported_parameters: ["tools"], pricing: { prompt: "-1", completion: "-1" } })).toMatchObject({ name: "Quick", maker: "Acme", price: null, efforts: null });
    // Gone, or not shaped like one of its ids.
    expect(routerModel({ ...listed, expiration_date: "2020-01-01" })).toBeNull();
    expect(routerModel({ ...listed, id: "javascript:alert(1)" })).toBeNull();
    expect(routerModel({ ...listed, id: "no-slash" })).toBeNull();
  });

  it("keeps the list for the hour, and the last copy when OpenRouter can't be reached", async () => {
    forgetOpenRouterModels();
    const env = { LOOKALYKE_URL: "http://fakes.test" } as Env;
    let asked = 0;
    let up = true;
    vi.stubGlobal("fetch", async (url: string) => {
      asked++;
      expect(url).toBe("http://fakes.test/openrouter/models?supported_parameters=tools&sort=top-weekly");
      return up ? new Response(JSON.stringify({ data: [{ id: "acme/quick-1", name: "Acme: Quick 1", context_length: 1000, pricing: { prompt: "0", completion: "0" } }, { id: "bad" }] })) : new Response("{}", { status: 503 });
    });
    expect((await openRouterModels(env)).map((m) => m.id)).toEqual(["acme/quick-1"]);
    await openRouterModels(env);
    expect(asked).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 61 * 60_000 });
    up = false;
    expect((await openRouterModels(env)).map((m) => m.id)).toEqual(["acme/quick-1"]);
    expect(asked).toBe(2);
    vi.useRealTimers();
    forgetOpenRouterModels();
  });
});

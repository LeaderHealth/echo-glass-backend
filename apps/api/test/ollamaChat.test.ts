import { LEVEL_PERMISSIONS } from "@crewtavo/core";
import type { ChatEvent, ChatFile } from "@crewtavo/core/assistantChat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { checkOllama, forgetOllamaModels, OLLAMA_CLOUD, ollamaAddress, ollamaModel, ollamaModels, OllamaProblem, ollamaWords, type OllamaModel } from "../src/integrations/ollama";

// Ollama is scripted: each request takes the next of `replies` and keeps what it was sent.
const state = vi.hoisted(() => ({
  replies: [] as Array<{ status?: number; body: unknown }>,
  requests: [] as Array<Record<string, any>>,
  ran: [] as Array<{ tool: string; args: unknown }>,
  used: [] as Array<Record<string, unknown>>,
  stored: {} as Record<string, Uint8Array>,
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
const { carryOn, chatModelFor, chatModels, browsableModels, serviceOf, sniffedType } = await import("../src/services/assistantChat");
type Turn = Parameters<typeof carryOn>[0];
type Row = Turn["answer"];

const admin = {
  from: (table: string) => ({
    update: () => ({ eq: async () => ({ error: null }) }),
    insert: async (row: Record<string, unknown>) => (table === "ai_usage" && state.used.push(row), { error: null }),
  }),
  storage: { from: () => ({ download: async (path: string) => (state.stored[path] ? { data: new Blob([state.stored[path]!]), error: null } : { data: null, error: { message: "gone" } }) }) },
};
const row = (fields: Partial<Row>): Row => ({ id: "a1", chat_id: "c1", role: "assistant", reply_to: "q1", current: true, text: "", context: null, files: [], note: null, steps: [], changes: [], thought: null, state: "working", model: "ollama:qwen3:8b", transcript: [], pending: null, created_at: "2026-12-04T15:00:00Z", ...fields });
const SEES: OllamaModel = { name: "qwen3:8b", size: "8B", context: 0, vision: true, thinking: true, remote: false };
const BLIND: OllamaModel = { name: "gpt-oss:20b", size: "20B", context: 131072, vision: false, thinking: true, remote: false };

function turn(events: ChatEvent[], fields: Partial<Turn> = {}, url = OLLAMA_CLOUD): Turn {
  return {
    env: { CREWTAVO_OLLAMA_PRIVATE_HOSTS: "localhost, 192.168.1.20" } as Env,
    admin: admin as unknown as Turn["admin"],
    ctx: { userId: "u1", companyId: "co1", access: null, role: "owner", permissions: [...LEVEL_PERMISSIONS.owner] } as unknown as Turn["ctx"],
    access: { level: "ask", areas: [] },
    readOnly: false,
    model: { id: "ollama:qwen3:8b", service: "ollama", name: "qwen3:8b", about: "", cant: ["pdfs"] },
    thinking: "standard",
    services: { claude: null, chatgpt: null, openrouter: null, ollama: { url, apiKey: url === OLLAMA_CLOUD ? "ol-key" : null, models: [SEES, BLIND] }, preferred: "chatgpt", only: null, aliases: [], plan: null },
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
  state.stored = {};
  forgetOllamaModels();
  vi.stubGlobal("fetch", async (url: URL | string, init: { body?: string; headers: Record<string, string>; redirect?: string }) => {
    state.requests.push({ url: String(url), key: init.headers.Authorization, redirect: init.redirect, ...(init.body ? JSON.parse(init.body) : {}) });
    const { status = 200, body } = state.replies.shift()!;
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the AI chat on an Ollama model", () => {
  it("looks something up and answers on Ollama's cloud, sending the tool's result back by its name, at no cost", async () => {
    state.replies = [
      { body: { message: { role: "assistant", content: "", thinking: "Smith's jobs first.", tool_calls: [{ function: { name: "list_jobs", arguments: { status: "open" } } }] }, done_reason: "stop", prompt_eval_count: 1000, eval_count: 40, eval_duration: 2e9 } },
      { body: { message: { role: "assistant", content: "One job is open: Smith roof repair." }, done_reason: "stop", prompt_eval_count: 1100, eval_count: 12 } },
    ];
    const events: ChatEvent[] = [];
    const t = turn(events);
    await carryOn(t);

    const [first, second] = state.requests;
    expect(first!.url).toBe("https://ollama.com/api/chat");
    expect(first!.key).toBe("Bearer ol-key");
    // Asked by Ollama's own name for it, not streamed, thinking on, following no redirect.
    expect(first).toMatchObject({ model: "qwen3:8b", stream: false, think: true, redirect: "error" });
    // Its cloud sizes a model's context itself.
    expect(first!.options).toBeUndefined();
    expect(first!.tools[0]).toMatchObject({ type: "function", function: { name: "list_jobs" } });
    expect(first!.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(first!.messages[1].content).toBe("What's open for Smith?\n\n<crewtavo_note>\nIt's Thursday.\n</crewtavo_note>");
    expect(second!.messages.slice(2)).toEqual([
      { role: "assistant", content: "", thinking: "Smith's jobs first.", tool_calls: [{ function: { name: "list_jobs", arguments: { status: "open" } } }] },
      { role: "tool", tool_name: "list_jobs", content: expect.stringContaining("Smith roof repair") },
    ]);
    expect(state.ran).toEqual([{ tool: "list_jobs", args: { status: "open" } }]);
    expect(t.answer).toMatchObject({ state: "done", text: "One job is open: Smith roof repair.", thought: { text: "Smith's jobs first." } });
    expect(t.answer.thought!.ms).toBeGreaterThan(0);
    expect(state.used.map((u) => [u.model, u.cost_usd, u.input_tokens, u.output_tokens])).toEqual([["ollama:qwen3:8b", 0, 1000, 40], ["ollama:qwen3:8b", 0, 1100, 12]]);
  });

  it("gives a model on their own computer room for the conversation, and gpt-oss a level to think at", async () => {
    state.replies = [{ body: { message: { content: "Hello." }, done_reason: "stop" } }];
    const t = turn([], { model: { id: "ollama:gpt-oss:20b", service: "ollama", name: "gpt-oss:20b", about: "" }, thinking: "extended" }, "http://localhost:11434");
    await carryOn(t);
    expect(state.requests[0]).toMatchObject({ url: "http://localhost:11434/api/chat", model: "gpt-oss:20b", think: "high", options: { num_ctx: 16384 } });
    expect(state.requests[0]!.key).toBeUndefined();
    expect(t.answer).toMatchObject({ state: "done", text: "Hello." });
  });

  it("hands a model on their own computer the tools' names, and each one's details only when it asks", async () => {
    state.replies = [
      { body: { message: { content: "", tool_calls: [{ function: { name: "tool_help", arguments: { names: ["list_jobs", "no_such_tool"] } } }] }, done_reason: "stop", prompt_eval_count: 900, eval_count: 10 } },
      // Its arguments written out as text, as some models do.
      { body: { message: { content: "", tool_calls: [{ function: { name: "use_tool", arguments: { name: "list_jobs", arguments: '{"status":"open"}' } } }] }, done_reason: "stop", prompt_eval_count: 1100, eval_count: 12 } },
      { body: { message: { content: "One job is open: Smith roof repair." }, done_reason: "stop", prompt_eval_count: 1200, eval_count: 9 } },
    ];
    const events: ChatEvent[] = [];
    const t = turn(events, {}, "http://localhost:11434");
    await carryOn(t);

    const [first, second, third] = state.requests;
    // Two tools of its own, and every tool of Crewtavo's as a line in what it's told: a fraction of their definitions.
    expect(first!.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(["tool_help", "use_tool"]);
    expect(first!.messages[0].content).toContain("- list_jobs: List jobs\n- add_note: Add a note");
    // Who it is, and that questions about Crewtavo itself go to its help rather than what it's told here.
    expect(first!.messages[0].content).toMatch(/you're Echo Assistant, Echo Glass's AI assistant, an AI/);
    expect(first!.messages[0].content).toMatch(/read Echo Glass's help with read_crewtavo_docs rather than answering from memory or from these instructions/);
    expect(JSON.stringify(first!.tools)).not.toContain("status");
    // What it asked about is answered without leaving the step, and what was sent before is sent again unchanged, so Ollama reads only what's new.
    expect(second!.messages.slice(0, first!.messages.length)).toEqual(first!.messages);
    const help = second!.messages.at(-1);
    expect(help).toMatchObject({ role: "tool", tool_name: "tool_help" });
    expect(help.content).toContain('{"name":"list_jobs","description":"List jobs","arguments":{');
    expect(help.content).toContain("There's no tool named no_such_tool.");
    // use_tool runs the tool it names, as that tool: looked up, shown and answered like any other.
    expect(state.ran).toEqual([{ tool: "list_jobs", args: { status: "open" } }]);
    expect(t.answer.steps.map((step) => step.tool)).toEqual(["list_jobs"]);
    expect(third!.messages.at(-1)).toEqual({ role: "tool", tool_name: "use_tool", content: expect.stringContaining("Smith roof repair") });
    expect(t.answer).toMatchObject({ state: "done", text: "One job is open: Smith roof repair." });
    expect(state.used).toHaveLength(3);
  });

  it("waits for an OK before a change, then makes it and tells the model by the tool's name", async () => {
    state.replies = [{ body: { message: { content: "I'll note that.", tool_calls: [{ function: { name: "add_note", arguments: { text: "Gutters", change_summary: "Add a note" } } }] }, done_reason: "stop" } }];
    const t = turn([]);
    await carryOn(t);
    expect(t.answer.state).toBe("waiting");
    expect(state.ran).toEqual([]);
    // The id it's OK'd by is made here (Ollama gives none), and ends with the tool's name.
    expect(t.answer.changes[0]!.id).toMatch(/^[0-9a-f-]{36}:add_note$/);
  });

  it("never asks a private address the server wasn't told it may, and says how to allow it", async () => {
    const events: ChatEvent[] = [];
    const t = turn(events, {}, "http://10.0.0.7:11434");
    await carryOn(t);
    expect(state.requests).toEqual([]);
    expect(t.answer.state).toBe("failed");
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("CREWTAVO_OLLAMA_PRIVATE_HOSTS to 10.0.0.7") });
  });

  it("says what went wrong in words, never Ollama's own", async () => {
    state.replies = [{ status: 400, body: { error: "registry.ollama.ai/library/tiny:latest does not support tools <script>" } }];
    const events: ChatEvent[] = [];
    await carryOn(turn(events));
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: "qwen3:8b can't use tools, which the Assistant needs to look things up. Pick another model." });
    expect(ollamaWords(new OllamaProblem("key"), { url: OLLAMA_CLOUD })).toContain("ollama.com/settings/keys");
    expect(ollamaWords(new OllamaProblem("unreachable"), { url: "http://192.168.1.20:11434" })).toContain("Couldn't reach Ollama at 192.168.1.20:11434");
  });

  it("shows a photo to a model that sees, a text file as words, and says what it couldn't show", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const files: ChatFile[] = [
      { path: "co1/ai-chat/u1/11111111-1111-4111-8111-111111111111.jpg", name: "roof.jpg", type: "image/jpeg", size: 7 },
      { path: "co1/ai-chat/u1/22222222-2222-4222-8222-222222222222.csv", name: "prices.csv", type: "text/csv", size: 9 },
      { path: "co1/ai-chat/u1/33333333-3333-4333-8333-333333333333.pdf", name: "bid.pdf", type: "application/pdf", size: 9 },
      // Named a photo, but not one: left out.
      { path: "co1/ai-chat/u1/44444444-4444-4444-8444-444444444444.png", name: "fake.png", type: "image/png", size: 4 },
      // Someone else's folder: never read.
      { path: "co1/ai-chat/u2/55555555-5555-4555-8555-555555555555.jpg", name: "theirs.jpg", type: "image/jpeg", size: 7 },
    ];
    state.stored = { [files[0]!.path]: jpeg, [files[1]!.path]: new TextEncoder().encode("item,5\n"), [files[3]!.path]: new TextEncoder().encode("<svg"), [files[4]!.path]: jpeg };
    state.replies = [{ body: { message: { content: "A shingle roof." }, done_reason: "stop" } }];
    const t = turn([], { history: [row({ id: "q1", role: "user", reply_to: null, text: "What's this?", files })] });
    await carryOn(t);
    const asked = state.requests[0]!.messages[1];
    expect(asked.images).toEqual([Buffer.from(jpeg).toString("base64")]);
    expect(asked.content).toContain('What\'s this?\n\n<attached_file name="prices.csv">\nitem,5\n\n</attached_file>');
    expect(asked.content).toContain("bid.pdf (qwen3:8b can't read PDFs)");
    expect(asked.content).toContain("fake.png (it couldn't be opened)");
    expect(asked.content).not.toContain("theirs.jpg");
  });
});

describe("Ollama's models and addresses", () => {
  it("offers the models that can call tools, with what each can be shown", () => {
    expect(ollamaModel({ name: "qwen3:8b", model: "qwen3:8b", details: { parameter_size: "8.2B" }, capabilities: ["completion", "vision", "tools", "thinking"] })).toEqual({ name: "qwen3:8b", size: "8.2B", context: 0, vision: true, thinking: true, remote: false });
    expect(ollamaModel({ name: "kimi:cloud", remote_host: "https://ollama.com:443", details: { context_length: 262144 }, capabilities: ["completion", "tools"] })).toMatchObject({ remote: true, context: 262144, vision: false });
    expect(ollamaModel({ name: "embed:latest", capabilities: ["embedding"] })).toBeNull();
    expect(ollamaModel({ name: "talks:latest", capabilities: ["completion"] })).toBeNull();
    expect(ollamaModel({ name: "bad name<script>", capabilities: ["completion", "tools"] })).toBeNull();
    // A server from before Ollama listed what each can do: offered, and it says so if it can't.
    expect(ollamaModel({ name: "old:latest" })).toMatchObject({ name: "old:latest", vision: false });
  });

  it("reads an address as people type one", () => {
    expect(ollamaAddress("192.168.1.20")).toBe("http://192.168.1.20:11434");
    expect(ollamaAddress(" my-pc:8080/ ")).toBe("http://my-pc:8080");
    expect(ollamaAddress("https://ollama.example.com/api")).toBe("https://ollama.example.com");
    expect(ollamaAddress("http://box.lan")).toBe("http://box.lan");
    for (const bad of ["", "ftp://x", "http://user:pass@host", "http://host/?a=1", "http://"]) expect(() => ollamaAddress(bad)).toThrow(OllamaProblem);
  });

  it("checks a server by listing its models, and a cloud key by asking who it is", async () => {
    const env = { CREWTAVO_OLLAMA_PRIVATE_HOSTS: "localhost" } as Env;
    state.replies = [{ body: { models: [{ name: "qwen3:8b", capabilities: ["completion", "tools"] }] } }];
    expect(await checkOllama(env, { url: "http://localhost:11434", apiKey: null })).toBeNull();
    expect(state.requests[0]!.url).toBe("http://localhost:11434/api/tags");
    state.replies = [{ body: { models: [{ name: "embed", capabilities: ["embedding"] }] } }];
    expect(await checkOllama(env, { url: "http://localhost:11434", apiKey: null })).toContain("none of its models can use tools");
    expect(await checkOllama({} as Env, { url: "http://localhost:11434", apiKey: null })).toContain("CREWTAVO_OLLAMA_PRIVATE_HOSTS to localhost");
    state.replies = [{ status: 401, body: { error: "invalid credentials" } }];
    expect(await checkOllama(env, { url: OLLAMA_CLOUD, apiKey: "wrong-key-000" })).toContain("didn't accept the key");
    expect(state.requests.at(-1)).toMatchObject({ url: "https://ollama.com/api/me", key: "Bearer wrong-key-000" });
    state.replies = [{ body: { name: "someone" } }];
    expect(await checkOllama(env, { url: OLLAMA_CLOUD, apiKey: "right-key-000" })).toBeNull();
  });

  it("keeps a server's list for a moment, and the last copy when it can't be reached", async () => {
    const env = { CREWTAVO_OLLAMA_PRIVATE_HOSTS: "localhost" } as Env;
    const server = { url: "http://localhost:11434", apiKey: null };
    state.replies = [{ body: { models: [{ name: "qwen3:8b", capabilities: ["completion", "tools"] }] } }];
    expect((await ollamaModels(env, server)).map((m) => m.name)).toEqual(["qwen3:8b"]);
    await ollamaModels(env, server);
    expect(state.requests).toHaveLength(1);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    state.replies = [{ status: 500, body: { error: "boom" } }];
    expect((await ollamaModels(env, server)).map((m) => m.name)).toEqual(["qwen3:8b"]);
    vi.useRealTimers();
    forgetOllamaModels();
    state.replies = [{ status: 500, body: { error: "boom" } }];
    await expect(ollamaModels(env, server)).rejects.toBeInstanceOf(OllamaProblem);
  });

  it("offers them in the chat, held to the models chosen for the team", () => {
    const env = {} as Env;
    const many = Array.from({ length: 9 }, (_, i): OllamaModel => ({ ...BLIND, name: `m${i}:latest` }));
    const services = { claude: { apiKey: "k" }, chatgpt: null, openrouter: null, ollama: { url: "http://192.168.1.20:11434", apiKey: null, models: [SEES, ...many] }, preferred: "claude" as const, only: null, aliases: [], plan: null };
    const { models } = chatModels(env, services);
    // The menu's few; the rest are a search away.
    expect(models.filter((m) => m.service === "ollama")).toHaveLength(6);
    expect(models.find((m) => m.id === "ollama:qwen3:8b")).toMatchObject({ name: "qwen3:8b", about: "8B · On your own server", cant: ["pdfs"] });
    expect(browsableModels(services)).toHaveLength(10);
    expect(chatModelFor(env, services, "ollama:m8:latest")).toMatchObject({ service: "ollama", cant: ["photos", "pdfs"] });
    expect(chatModelFor(env, services, "ollama:nope")).toBeNull();
    // Ollama's names can look like anyone's: the prefix says whose it is.
    expect([serviceOf("ollama:hf.co/acme/model:Q4"), serviceOf("ollama:gpt-oss:20b"), serviceOf("acme/m1")]).toEqual(["ollama", "ollama", "openrouter"]);
    // Only what an owner or admin chose: the menu, the default, and what an ask may name.
    const held = { ...services, only: ["claude-haiku-5-5", "ollama:qwen3:8b"] };
    expect(chatModels(env, held)).toEqual({ models: [expect.objectContaining({ id: "claude-haiku-5-5" }), expect.objectContaining({ id: "ollama:qwen3:8b" })], model: "claude-haiku-5-5" });
    expect(chatModelFor(env, held, "claude-opus-5-5")).toBeNull();
    expect(chatModelFor(env, held, "ollama:m8:latest")).toBeNull();
    expect(chatModelFor(env, { ...held, ollama: { ...held.ollama, models: [] } }, "ollama:anything")).toBeNull();
  });

  it("tells what a file is by its first bytes, whatever it's called", () => {
    expect(sniffedType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]), { name: "a.png", type: "image/png" })).toBe("image/png");
    // Named a PNG, really a JPEG: told as what it is.
    expect(sniffedType(new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), { name: "a.png", type: "image/png" })).toBe("image/jpeg");
    expect(sniffedType(new TextEncoder().encode("%PDF-1.7"), { name: "a.pdf", type: "application/pdf" })).toBe("application/pdf");
    expect(sniffedType(new TextEncoder().encode("MZ\u0000\u0000"), { name: "a.pdf", type: "application/pdf" })).toBeNull();
    expect(sniffedType(new TextEncoder().encode("a,b\n1,2"), { name: "a.csv", type: "" })).toBe("text/plain");
    expect(sniffedType(new Uint8Array([0x4d, 0x5a, 0, 0]), { name: "a.txt", type: "text/plain" })).toBeNull();
    expect(sniffedType(new Uint8Array([1, 2, 3]), { name: "a.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })).toBeNull();
  });
});

describe("what a question may carry", () => {
  it("knows a photo, a PDF and a text file, and which a model can be shown", async () => {
    const { chatFileKind, chatModelsAllowed, modelTakes, isRouterModel } = await import("@crewtavo/core/assistantChat");
    expect([chatFileKind({ name: "a.jpg", type: "image/jpeg" }), chatFileKind({ name: "bid.pdf", type: "" }), chatFileKind({ name: "notes.md", type: "" }), chatFileKind({ name: "prices.csv", type: "application/vnd.ms-excel" })]).toEqual(["photo", "pdf", "text", "text"]);
    // Word, Excel, video, a HEIC photo, and a picture named like a text file: not taken.
    expect([chatFileKind({ name: "a.docx", type: "" }), chatFileKind({ name: "a.xlsx", type: "" }), chatFileKind({ name: "a.mp4", type: "video/mp4" }), chatFileKind({ name: "a.heic", type: "image/heic" }), chatFileKind({ name: "a.txt", type: "image/svg+xml" })]).toEqual([null, null, null, null, null]);
    expect([modelTakes({}, "photo"), modelTakes({ cant: ["pdfs"] }, "photo"), modelTakes({ cant: ["pdfs"] }, "pdf"), modelTakes({ cant: ["photos", "pdfs"] }, "text")]).toEqual([true, true, false, true]);
    // The team's models: a list of ids, or every model when there's none.
    expect(chatModelsAllowed({ models: ["a", "", 3, "b"] })).toEqual(["a", "b"]);
    expect([chatModelsAllowed({ models: [] }), chatModelsAllowed({}), chatModelsAllowed(null), chatModelsAllowed({ models: "a" })]).toEqual([null, null, null, null]);
    expect([isRouterModel("acme/m1"), isRouterModel("ollama:hf.co/acme/m1")]).toEqual([true, false]);
  });
});

/**
 * Ollama: open models, run on the business's own computer or server, or on Ollama's cloud
 * (docs.ollama.com/api). The AI chat asks through its own chat API (/api/chat), which is the same
 * in both places: its cloud at https://ollama.com with a key from ollama.com/settings/keys, a
 * server of the business's own at the address they give, with a key only if something in front of
 * it asks for one. The models offered are the ones the server lists (/api/tags) that can call
 * tools: the chat looks things up and makes changes with them, and is nothing without.
 *
 * A server of the business's own is an address someone typed, asked from this server: one on a
 * private network (localhost, 192.168.1.20, host.docker.internal) is only asked when whoever runs
 * Crewtavo named it in CREWTAVO_OLLAMA_PRIVATE_HOSTS, as a mail server is (lib/smtp.ts smtpReach),
 * so the Apps page can't be used to look around the network Crewtavo runs on. What an address
 * answers is read as Ollama's own JSON or not at all, and never shown.
 */
import type { Env } from "../env";
import { PrivateAddressError, privateHost, publicGet, publicPost, readLimited } from "../lib/publicHttp";
import { hostKey } from "../lib/smtp";

export const OLLAMA_CLOUD = "https://ollama.com";

export interface OllamaServer {
  /** Where it is, with no "/" at the end: Ollama's cloud, or the business's own. */
  url: string;
  apiKey: string | null;
}
export const isOllamaCloud = (server: Pick<OllamaServer, "url">) => server.url === OLLAMA_CLOUD;

type Reach = Pick<Env, "CREWTAVO_OLLAMA_PRIVATE_HOSTS">;

export type OllamaKind = "address" | "private" | "unreachable" | "key" | "model" | "tools" | "memory" | "busy" | "timeout" | "error";

export class OllamaProblem extends Error {
  override name = "OllamaProblem";
  constructor(
    readonly kind: OllamaKind,
    readonly status = 0,
  ) {
    super(`Ollama ${kind}${status ? ` (${status})` : ""}`);
  }
}

/**
 * A server's address as it's kept, from what someone typed: "192.168.1.20" and "my-pc:11434" are
 * plain http on Ollama's own port, as Ollama serves it; an address with https:// or http:// is
 * taken as it is. No sign-in, query or fragment rides along in it.
 */
export function ollamaAddress(typed: string): string {
  const text = typed.trim();
  const whole = /^https?:\/\//i.test(text);
  // Another scheme (ftp://x) would otherwise read as a server named "ftp".
  if (!whole && text.includes("://")) throw new OllamaProblem("address");
  let url: URL;
  try {
    url = new URL(whole ? text : `http://${text}`);
  } catch {
    throw new OllamaProblem("address");
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new OllamaProblem("address");
  if (!whole && !url.port) url.port = "11434";
  // Pasted from a client's settings, it may end in the API's own path.
  return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/(api|v1)$/, "")}`;
}

/** The private servers whoever runs Crewtavo lets it ask: exact names and addresses, as CREWTAVO_SMTP_PRIVATE_HOSTS. */
const allowedHere = (env: Reach, url: URL) => (env.CREWTAVO_OLLAMA_PRIVATE_HOSTS ?? "").split(/[\s,]+/).map(hostKey).filter(Boolean).includes(hostKey(url.hostname));

/** An answer is JSON of a few megabytes at most (a long answer and its thinking). */
const MOST_BYTES = 16 * 1024 * 1024;

/** Ollama's errors are a status and {"error": "..."} (docs.ollama.com/api/errors); its words pick the kind, and go no further. */
function problemOf(status: number, said: string): OllamaProblem {
  const kind: OllamaKind =
    status === 401 || status === 403 ? "key"
    : /does not support tools/i.test(said) ? "tools"
    : /more system memory|out of memory|insufficient memory/i.test(said) ? "memory"
    : status === 404 || status === 400 ? "model"
    : status === 429 ? "busy"
    : status === 502 || status === 503 || status === 504 ? "unreachable"
    : "error";
  return new OllamaProblem(kind, status);
}

async function call(env: Reach, server: OllamaServer, path: string, body: unknown | null, timeoutMs: number, stopped?: AbortSignal): Promise<unknown> {
  const url = new URL(`${server.url}${path}`);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  if (server.apiKey) headers.Authorization = `Bearer ${server.apiKey}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = stopped ? AbortSignal.any([stopped, timeout]) : timeout;
  let status: number;
  let text: string;
  try {
    if (isOllamaCloud(server) || allowedHere(env, url)) {
      // A redirect is followed nowhere: the address asked is the one that was allowed.
      const response = await fetch(url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, redirect: "error", signal });
      status = response.status;
      text = await response.text();
    } else {
      if (privateHost(url)) throw new PrivateAddressError(url.hostname);
      // Looked up for the connection itself, so a name that answers with a private address is refused too.
      const response = body ? await publicPost(url, headers, new TextEncoder().encode(JSON.stringify(body)), signal) : await publicGet(url, headers, signal);
      status = response.statusCode ?? 0;
      text = await readLimited(response, MOST_BYTES);
    }
  } catch (error) {
    if (stopped?.aborted) throw error;
    if (error instanceof PrivateAddressError) throw new OllamaProblem("private");
    throw new OllamaProblem(timeout.aborted ? "timeout" : "unreachable");
  }
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not Ollama's JSON: whatever is at that address isn't Ollama, or its answer was cut off.
  }
  const said = json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "";
  if (status < 200 || status >= 300) throw problemOf(status, said);
  if (!json || typeof json !== "object") throw new OllamaProblem("unreachable", status);
  if (said) throw problemOf(500, said);
  return json;
}

export interface OllamaModel {
  /** As Ollama names it: "qwen3:8b", "gpt-oss:120b-cloud". */
  name: string;
  /** "27B": how many parameters, where it says. */
  size: string;
  /** How many tokens of conversation it takes, where it says; else 0. */
  context: number;
  /** It can be shown a photo. */
  vision: boolean;
  /** It thinks before answering, and can be told how much. */
  thinking: boolean;
  /** It runs on Ollama's cloud, though asked through the business's own server. */
  remote: boolean;
}

interface Listed {
  name?: unknown;
  model?: unknown;
  remote_host?: unknown;
  details?: { parameter_size?: unknown; context_length?: unknown } | null;
  capabilities?: unknown;
}

/** One model of a server's list as the chat offers it; null for one it can't use (it can't call tools, or only makes embeddings). */
export function ollamaModel(m: Listed): OllamaModel | null {
  const name = typeof m.model === "string" && m.model ? m.model : m.name;
  if (typeof name !== "string" || !/^[\w.~@/-]+(:[\w.~-]+)?$/.test(name) || name.length > 120) return null;
  // shortcut: a server from before Ollama listed what each model can do offers them all, and one that can't use tools says so when asked; upgrade by asking /api/show for each.
  const can = Array.isArray(m.capabilities) ? m.capabilities : null;
  if (can && !(can.includes("completion") && can.includes("tools"))) return null;
  const context = Number(m.details?.context_length);
  return {
    name,
    size: typeof m.details?.parameter_size === "string" ? m.details.parameter_size.slice(0, 12) : "",
    context: Number.isFinite(context) && context > 0 ? context : 0,
    vision: Boolean(can?.includes("vision")),
    thinking: Boolean(can?.includes("thinking")),
    remote: typeof m.remote_host === "string" && m.remote_host.length > 0,
  };
}

async function listModels(env: Reach, server: OllamaServer, timeoutMs: number): Promise<OllamaModel[]> {
  const body = (await call(env, server, "/api/tags", null, timeoutMs)) as { models?: unknown };
  return (Array.isArray(body.models) ? (body.models as Listed[]) : []).flatMap((m) => ollamaModel(m) ?? []).slice(0, 500);
}

// shortcut: kept per server process. Ollama's cloud list is the same for everyone, an hour; a server of the business's own, half a minute, so a model just pulled shows.
const kept = new Map<string, { at: number; models: OllamaModel[] }>();
const loading = new Map<string, Promise<OllamaModel[]>>();

/** The models a server offers the chat. When it can't be reached, the last list read does; with none, it throws. */
export async function ollamaModels(env: Reach, server: OllamaServer): Promise<OllamaModel[]> {
  const cloud = isOllamaCloud(server);
  const hit = kept.get(server.url);
  if (hit && Date.now() - hit.at < (cloud ? 60 * 60_000 : 30_000)) return hit.models;
  let asked = loading.get(server.url);
  if (!asked) {
    asked = listModels(env, server, cloud ? 15_000 : 6_000)
      .then((models) => {
        kept.set(server.url, { at: Date.now(), models });
        return models;
      })
      .catch((error: unknown) => {
        if (hit) return hit.models;
        throw error;
      })
      .finally(() => loading.delete(server.url));
    loading.set(server.url, asked);
  }
  return asked;
}

/** For tests, and after a server's address or key changes: forget the kept lists. */
export const forgetOllamaModels = () => kept.clear();

export interface OllamaAnswer {
  message?: {
    content?: unknown;
    thinking?: unknown;
    tool_calls?: Array<{ function?: { name?: unknown; arguments?: unknown } }> | null;
  } | null;
  done_reason?: string;
  /** Tokens read and written, and how long the writing took (nanoseconds). */
  prompt_eval_count?: number;
  eval_count?: number;
  eval_duration?: number;
}

/** One round of a chat (not streamed): the answer as Ollama sent it. `stopped` gives up the wait when the person stops the answer. */
export async function chatWithOllama(env: Reach, server: OllamaServer, body: Record<string, unknown>, timeoutMs: number, stopped?: AbortSignal): Promise<OllamaAnswer> {
  return (await call(env, server, "/api/chat", { ...body, stream: false }, timeoutMs, stopped)) as OllamaAnswer;
}

/** A server's address as people say it: "192.168.1.20:11434". */
export const ollamaHost = (server: Pick<OllamaServer, "url">) => server.url.replace(/^https?:\/\//, "");

/** What a problem reaching Ollama says, to the admin saving it and to the person asking. */
export function ollamaWords(problem: OllamaProblem, server: Pick<OllamaServer, "url">, model?: string): string {
  const cloud = isOllamaCloud(server);
  const where = cloud ? "Ollama's cloud" : `Ollama at ${ollamaHost(server)}`;
  switch (problem.kind) {
    case "address":
      return "That doesn't look like a server's address. Use one like 192.168.1.20:11434 or https://ollama.example.com.";
    case "private":
      return `${ollamaHost(server)} is on a private network, and Echo Glass only asks servers on the internet unless whoever runs it allows one. They can, by setting CREWTAVO_OLLAMA_PRIVATE_HOSTS to ${new URL(server.url).hostname.replace(/^\[|\]$/g, "")}.`;
    case "unreachable":
      return cloud ? "Ollama's cloud isn't answering right now. Try again in a moment." : `Couldn't reach ${where}. Check the address, that Ollama is running, and that the server Echo Glass runs on can reach it.`;
    case "key":
      return cloud ? "Ollama didn't accept the key. Check that it was copied whole, from ollama.com/settings/keys." : `${where} asked for a key, and didn't accept this one.`;
    case "model":
      return model ? `${where} doesn't have ${model} anymore, or couldn't take this ask with it. Pick another model.` : `${where} couldn't take that ask.`;
    case "tools":
      return `${model ?? "That model"} can't use tools, which the Assistant needs to look things up. Pick another model.`;
    case "memory":
      return `The computer running Ollama doesn't have the memory for ${model ?? "that model"} with a conversation this long. Pick a smaller model, or one on Ollama's cloud.`;
    case "busy":
      return cloud ? "Ollama's cloud is busy, or your plan's usage for now is used up. Try again later, or pick another model." : `${where} is busy. Try again in a moment.`;
    case "timeout":
      return cloud ? "The AI took too long to answer. Try again." : `${model ?? "The model"} took too long to answer. A model on your own computer reads Echo Glass's instructions slowly the first time; try again, or pick a smaller one.`;
    default:
      return `${where} had a problem answering. Try again.`;
  }
}

/**
 * Checked before it's saved: its cloud by asking who the key is (free), a server of the business's
 * own by listing its models. Null when it's good; else what to tell the person saving it.
 */
export async function checkOllama(env: Reach, server: OllamaServer): Promise<string | null> {
  try {
    if (isOllamaCloud(server)) {
      // The cloud's model list is public, so it says nothing about a key; this does. Anything but a plain "no" lets the key through, and the first ask says if it's wrong.
      await call(env, server, "/api/me", {}, 15_000).catch((error: unknown) => {
        if (error instanceof OllamaProblem && (error.kind === "key" || error.kind === "unreachable" || error.kind === "timeout")) throw error;
      });
      return null;
    }
    kept.delete(server.url);
    const models = await listModels(env, server, 10_000);
    return models.length ? null : `Ollama at ${ollamaHost(server)} answered, but none of its models can use tools, which the Assistant needs. Pull one that can (ollama.com/search?c=tools), then save again.`;
  } catch (error) {
    if (error instanceof OllamaProblem) return ollamaWords(error, server);
    throw error;
  }
}

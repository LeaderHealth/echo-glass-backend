/**
 * OpenRouter: one key for hundreds of models from many makers (openrouter.ai/docs). The AI chat
 * asks through its Chat Completions API with the company's own key, and OpenRouter bills the
 * company's account. The models offered come from its public list, kept to the ones that can
 * call tools: the chat looks things up and makes changes with them, and is nothing without.
 */
import { serviceUrl, type Env } from "../env";

type Reach = Pick<Env, "LOOKALYKE_URL">;
const api = (env: Reach) => serviceUrl(env, "openrouter", "https://openrouter.ai/api/v1");

export type OpenRouterKind = "key" | "credit" | "blocked" | "model" | "busy" | "timeout" | "unavailable" | "error";

export class OpenRouterProblem extends Error {
  override name = "OpenRouterProblem";
  constructor(
    readonly kind: OpenRouterKind,
    readonly status = 0,
  ) {
    super(`OpenRouter ${kind}${status ? ` (${status})` : ""}`);
  }
}

/** openrouter.ai/docs/api_reference/errors-and-debugging: the same codes as HTTP statuses and inside an answer. */
export function problemOf(status: number): OpenRouterProblem {
  const kind: OpenRouterKind =
    status === 401 ? "key" : status === 402 ? "credit" : status === 403 ? "blocked" : status === 400 || status === 404 ? "model" : status === 408 ? "timeout" : status === 429 ? "busy" : status === 502 || status === 503 ? "unavailable" : "error";
  return new OpenRouterProblem(kind, status);
}

/** Null when OpenRouter takes the key; else what to tell the person who pasted it. Nothing is asked of a model, so it costs nothing. */
export async function checkOpenRouterKey(env: Reach, apiKey: string): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch(`${api(env)}/key`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
  } catch {
    return "Couldn't reach OpenRouter to check the key. Try again in a moment.";
  }
  if (response.ok) return null;
  if (response.status === 401 || response.status === 403) return "OpenRouter didn't accept that key. Check that it was copied whole, from openrouter.ai/keys.";
  return "Couldn't check the key with OpenRouter just now. Try again in a moment.";
}

export interface RouterModel {
  /** "anthropic/claude-sonnet-5.5": the maker, then the model. */
  id: string;
  name: string;
  maker: string;
  /** How many tokens of conversation it takes. */
  context: number;
  /** US dollars per million tokens read and written; null where OpenRouter picks the model and the price with it. */
  price: { in: number; out: number } | null;
  /** The reasoning efforts it takes; null for a model that doesn't reason. */
  efforts: string[] | null;
  /** It can be shown a photo; and it reads a PDF itself (for one that doesn't, OpenRouter reads the PDF and gives it the words). */
  photos: boolean;
  files: boolean;
}

interface Listed {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  expiration_date?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown } | null;
  supported_parameters?: unknown;
  architecture?: { input_modalities?: unknown } | null;
  reasoning?: { supported_efforts?: unknown } | null;
}

const title = (slug: string) => slug.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** One model of OpenRouter's list as the chat offers it; null for one it can't use (gone, or misshapen). */
export function routerModel(m: Listed, now = Date.now()): RouterModel | null {
  if (typeof m.id !== "string" || !/^[\w.~-]+\/[\w.:~-]+$/.test(m.id) || m.id.length > 100) return null;
  if (typeof m.expiration_date === "string" && Date.parse(m.expiration_date) <= now) return null;
  // "Anthropic: Claude Sonnet 5.5" is the maker and the model; a name without one takes the maker from its id.
  const full = typeof m.name === "string" && m.name.trim() ? m.name.trim().slice(0, 120) : m.id;
  const split = full.indexOf(": ");
  const maker = split > 0 ? full.slice(0, split) : title(m.id.split("/")[0]!.replace(/^~/, ""));
  const per = (v: unknown) => (typeof v === "string" || typeof v === "number" ? Number(v) * 1_000_000 : NaN);
  const [paidIn, paidOut] = [per(m.pricing?.prompt), per(m.pricing?.completion)];
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
  const takes = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
  const efforts = Array.isArray(m.reasoning?.supported_efforts) ? m.reasoning.supported_efforts.filter((e): e is string => typeof e === "string") : null;
  return {
    id: m.id,
    name: split > 0 ? full.slice(split + 2) : full,
    maker,
    context: typeof m.context_length === "number" && m.context_length > 0 ? m.context_length : 0,
    price: paidIn >= 0 && paidOut >= 0 ? { in: paidIn, out: paidOut } : null,
    efforts: efforts?.length ? efforts : params.includes("reasoning") ? ["low", "medium", "high"] : null,
    photos: takes.includes("image"),
    files: takes.includes("file"),
  };
}

const KEPT_MS = 60 * 60_000;
// shortcut: kept per server process for an hour, so a model OpenRouter adds shows within the hour.
const kept = new Map<string, { at: number; models: RouterModel[] }>();
const loading = new Map<string, Promise<RouterModel[]>>();

/**
 * The models the chat can use, the most used this week first. The list is public (no key goes with
 * the ask) and the same for every company, so one copy is kept for an hour; when OpenRouter can't be
 * reached, the last copy does.
 */
export async function openRouterModels(env: Reach): Promise<RouterModel[]> {
  const base = api(env);
  const hit = kept.get(base);
  if (hit && Date.now() - hit.at < KEPT_MS) return hit.models;
  let asked = loading.get(base);
  if (!asked) {
    asked = (async () => {
      const response = await fetch(`${base}/models?supported_parameters=tools&sort=top-weekly`, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw problemOf(response.status);
      const body = (await response.json()) as { data?: unknown };
      const models = (Array.isArray(body.data) ? (body.data as Listed[]) : []).flatMap((m) => routerModel(m) ?? []).slice(0, 1500);
      if (!models.length) throw new OpenRouterProblem("unavailable");
      kept.set(base, { at: Date.now(), models });
      return models;
    })()
      .catch((error: unknown) => {
        if (hit) return hit.models;
        throw error instanceof OpenRouterProblem ? error : new OpenRouterProblem("unavailable");
      })
      .finally(() => loading.delete(base));
    loading.set(base, asked);
  }
  return asked;
}

/** For tests: forget the kept list. */
export const forgetOpenRouterModels = () => kept.clear();

export interface RouterAnswer {
  model?: string;
  error?: { code?: number | string } | null;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
    /** What the answer cost, in US dollars, as OpenRouter charges it. */
    cost?: number | null;
  } | null;
  choices?: Array<{
    finish_reason?: string | null;
    error?: { code?: number | string } | null;
    message?: {
      content?: unknown;
      reasoning?: unknown;
      reasoning_details?: unknown;
      refusal?: unknown;
      tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }> | null;
    } | null;
  }> | null;
}

/** A Chat Completions request with the company's key: the answer as OpenRouter sent it. `stopped` gives up the wait when the person stops the answer. */
export async function completeWithKey(env: Reach, apiKey: string, body: Record<string, unknown>, timeoutMs: number, stopped?: AbortSignal): Promise<RouterAnswer> {
  let response: Response;
  try {
    response = await fetch(`${api(env)}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: stopped ? AbortSignal.any([stopped, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (stopped?.aborted) throw error;
    throw new OpenRouterProblem((error as Error)?.name === "TimeoutError" ? "timeout" : "unavailable");
  }
  if (!response.ok) throw problemOf(response.status);
  const answer = (await response.json().catch(() => null)) as RouterAnswer | null;
  // A model's own failure can come inside a 200 (its docs: "the error is embedded in the final response").
  const inside = answer?.error ?? answer?.choices?.[0]?.error;
  if (!answer || inside) throw problemOf(Number(inside?.code) || 502);
  return answer;
}

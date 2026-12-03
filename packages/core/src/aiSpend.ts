/**
 * What AI costs a company, and how much each person may spend on it a month: in US dollars, worked
 * out from what Claude or OpenAI charge for each answer (the tokens it read and wrote). An owner or
 * admin sets a monthly budget for a role and, over it, for one person (Settings → AI assistants);
 * the API stops a person's asks on the company's key once they've spent theirs
 * (apps/api/src/services/aiSpend.ts). Asks on a person's own ChatGPT plan cost the company nothing
 * and aren't counted.
 */
import type { Role } from "./roles";

/** Tokens one answer used. `input` leaves out what was read from the cache (`cached`) and written to it (`cacheWrite`). */
export interface AiTokens {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

/** US dollars per million tokens. `long`: the higher price once a prompt is longer than `over` tokens. */
interface Price {
  input: number;
  cached: number;
  output: number;
  long?: { over: number; input: number; cached: number; output: number };
}

// Claude: Anthropic's model prices (a 5-minute cache write costs 1.25× input). OpenAI:
// developers.openai.com/api/docs/pricing, standard tier. Checked 2026-12-03.
export const AI_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, cached: 0.2, output: 40 },
  "claude-opus-5-5": { input: 4, cached: 0.2, output: 20 },
  "claude-sonnet-5-5": { input: 2, cached: 0.1, output: 10 },
  "claude-haiku-5-5": { input: 0.1, cached: 0.01, output: 0.5, long: { over: 100_000, input: 0.5, cached: 0.05, output: 2.5 } },
  "gpt-6-astra": { input: 10, cached: 1, output: 50, long: { over: 272_000, input: 20, cached: 2, output: 75 } },
  "gpt-6.1-sol": { input: 2, cached: 0.1, output: 10, long: { over: 272_000, input: 4, cached: 0.2, output: 15 } },
  "gpt-6.1-terra": { input: 1, cached: 0.05, output: 5, long: { over: 272_000, input: 2, cached: 0.1, output: 7.5 } },
  "gpt-6-luna": { input: 0.1, cached: 0.01, output: 0.5, long: { over: 272_000, input: 0.2, cached: 0.02, output: 0.75 } },
};

// shortcut: a model not in the table (a newer one, or a dated name of one) is priced as the dearest
// one listed, so a budget never runs long; add it to AI_PRICES when it's offered.
const DEAREST = AI_PRICES["gpt-6-astra"]!;

/** The price list a model's name falls under: its own, or the longest listed name it starts with ("gpt-6.1-sol-2026-11-04"). */
export function priceOf(model: string): Price {
  const name = Object.keys(AI_PRICES)
    .filter((k) => model === k || model.startsWith(`${k}-`))
    .sort((a, b) => b.length - a.length)[0];
  return name ? AI_PRICES[name]! : DEAREST;
}

/** What one answer cost, in US dollars. */
export function aiCost(model: string, tokens: AiTokens): number {
  const base = priceOf(model);
  const prompt = tokens.input + tokens.cached + tokens.cacheWrite;
  const p = base.long && prompt > base.long.over ? base.long : base;
  return (tokens.input * p.input + tokens.cacheWrite * p.input * 1.25 + tokens.cached * p.cached + tokens.output * p.output) / 1_000_000;
}

/** Monthly budgets in US dollars: for each role, and for one person over their role's. Not set: no limit. */
export interface AiBudgets {
  roles?: Partial<Record<Role, number>>;
  people?: Record<string, number>;
}

const isAmount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** How much a person may spend on AI a month, from `settings.assistants`: their own budget, else their role's; null for no limit. The owner has none. */
export function aiBudgetFor(assistants: { budgets?: unknown } | null | undefined, role: Role, userId: string): number | null {
  if (role === "owner") return null;
  const budgets = (assistants?.budgets ?? {}) as AiBudgets;
  const own = budgets.people?.[userId];
  if (isAmount(own)) return own;
  const theirs = budgets.roles?.[role];
  return isAmount(theirs) ? theirs : null;
}

/** In US dollars, whatever the company's own currency: "$4.20". */
export const usd = (amount: number) => `$${amount.toFixed(2)}`;

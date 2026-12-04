/**
 * What AI costs the company, written down answer by answer, and each person held to their monthly
 * budget (packages/core/src/aiSpend.ts, the ai_usage migration). Only what goes on the company's
 * Claude, OpenAI or OpenRouter key, or the server's, counts: an ask on someone's own ChatGPT plan costs the
 * company nothing, and goes on past a budget.
 */
import { aiBudgetFor, aiCost, usd, type AiTokens } from "@crewtavo/core/aiSpend";
import { isRole } from "@crewtavo/core/roles";
import { HttpError } from "../lib/http";
import type { Db } from "../lib/supabase";

export interface Spender {
  companyId: string;
  /** Null for what no one asked for themselves: an automation, checking a key. */
  userId: string | null;
}

/** Writes down what one answer cost: `cost` where the service says what it charged (OpenRouter), else worked out from the model's list price. A failure to is logged, never the answer's failure. */
export async function recordAiUse(admin: Db, who: Spender, model: string, tokens: AiTokens, cost?: number | null): Promise<void> {
  try {
    const { error } = await admin.from("ai_usage").insert({
      company_id: who.companyId,
      user_id: who.userId,
      model,
      input_tokens: tokens.input,
      cached_tokens: tokens.cached,
      cache_write_tokens: tokens.cacheWrite,
      output_tokens: tokens.output,
      cost_usd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : aiCost(model, tokens),
    });
    if (error) throw new Error(error.message);
  } catch (error) {
    console.error("Couldn't write down what an AI answer cost", who.companyId, error instanceof Error ? error.message : error);
  }
}

/** The tokens in a Claude answer's usage. */
export function claudeTokens(usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | null | undefined): AiTokens {
  return { input: usage?.input_tokens ?? 0, cached: usage?.cache_read_input_tokens ?? 0, cacheWrite: usage?.cache_creation_input_tokens ?? 0, output: usage?.output_tokens ?? 0 };
}

export interface OpenAiUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
  output_tokens_details?: { reasoning_tokens?: number } | null;
}

/** The tokens in an OpenAI response's usage, whose input_tokens count the cached ones too. */
export function openAiTokens(usage: OpenAiUsage | null | undefined): AiTokens {
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
  return { input: Math.max(0, (usage?.input_tokens ?? 0) - cached), cached, cacheWrite: 0, output: usage?.output_tokens ?? 0 };
}

export const NO_AI_BUDGET = "There's no AI budget for you this month. An owner or admin can give you one under Settings → AI assistants.";
export const budgetUsed = (budget: number) => `You've used your ${usd(budget)} of AI for this month. An owner or admin can raise it under Settings → AI assistants.`;

/**
 * Refuses an ask on the company's key once the person has spent their monthly budget (their own,
 * else their role's). The answer that takes them past it still finishes: what it costs is known
 * only once it has.
 */
export async function holdToBudget(admin: Db, companyId: string, userId: string): Promise<void> {
  const [member, company] = await Promise.all([
    admin.from("memberships").select("role").eq("company_id", companyId).eq("user_id", userId).maybeSingle(),
    admin.from("companies").select("settings").eq("id", companyId).maybeSingle(),
  ]);
  const unread = member.error ?? company.error;
  if (unread) throw new Error(`Couldn't read the AI budget: ${unread.message}`);
  const role = member.data?.role;
  if (!isRole(role)) return;
  const budget = aiBudgetFor((company.data?.settings as { assistants?: { budgets?: unknown } } | null)?.assistants, role, userId);
  if (budget === null) return;
  if (budget === 0) throw new HttpError(429, NO_AI_BUDGET);
  const { data, error } = await admin.rpc("ai_spend_this_month", { p_company: companyId, p_user: userId });
  if (error) throw new Error(`Couldn't read what was spent on AI: ${error.message}`);
  if (Number(data?.[0]?.spent ?? 0) >= budget) throw new HttpError(429, budgetUsed(budget));
}

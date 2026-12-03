import { describe, expect, it } from "vitest";
import { HttpError } from "../src/lib/http";
import type { Db } from "../src/lib/supabase";
import { budgetUsed, claudeTokens, holdToBudget, NO_AI_BUDGET, openAiTokens } from "../src/services/aiSpend";

/** Just enough of the database for holdToBudget: the person's role, the company's settings, and what they've spent. */
function db(role: string, assistants: unknown, spent: number | null) {
  const one = (data: unknown) => ({ maybeSingle: async () => ({ data, error: null }) });
  const asked: string[] = [];
  const admin = {
    from: (table: string) => ({
      select: () => ({
        eq: () => (table === "memberships" ? { eq: () => one({ role }) } : one({ settings: { assistants } })),
      }),
    }),
    rpc: async (name: string) => {
      asked.push(name);
      return { data: spent === null ? [] : [{ user_id: "u1", spent }], error: null };
    },
  };
  return { admin: admin as unknown as Db, asked };
}

const refusal = (p: Promise<void>) => p.then(() => null, (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.message}` : String(e)));

describe("a person's monthly AI budget", () => {
  const budgets = { budgets: { roles: { office: 20, field_crew: 0 }, people: { u1: 50 } } };

  it("lets them ask until they've spent it", async () => {
    expect(await refusal(holdToBudget(db("office", budgets, 49.99).admin, "c1", "u1"))).toBeNull();
    expect(await refusal(holdToBudget(db("office", budgets, 50).admin, "c1", "u1"))).toBe(`429 ${budgetUsed(50)}`);
    expect(budgetUsed(50)).toBe("You've used your $50.00 of AI for this month. An owner or admin can raise it under Settings → AI assistants.");
  });

  it("holds them to their role's when they have none of their own", async () => {
    expect(await refusal(holdToBudget(db("office", budgets, 20).admin, "c1", "u2"))).toBe(`429 ${budgetUsed(20)}`);
    expect(await refusal(holdToBudget(db("office", budgets, null).admin, "c1", "u2"))).toBeNull();
  });

  it("refuses at once with a budget of nothing, and never reads the spending without a budget", async () => {
    const none = db("field_crew", budgets, 0);
    expect(await refusal(holdToBudget(none.admin, "c1", "u2"))).toBe(`429 ${NO_AI_BUDGET}`);
    const free = db("estimator", budgets, 1000);
    expect(await refusal(holdToBudget(free.admin, "c1", "u2"))).toBeNull();
    expect([...none.asked, ...free.asked]).toEqual([]);
  });

  it("never limits the owner", async () => {
    expect(await refusal(holdToBudget(db("owner", { budgets: { people: { u1: 1 } } }, 500).admin, "c1", "u1"))).toBeNull();
  });
});

describe("the tokens an answer used", () => {
  it("reads Claude's usage, cache and all", () => {
    expect(claudeTokens({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: null })).toEqual({ input: 10, cached: 100, cacheWrite: 0, output: 5 });
    expect(claudeTokens(undefined)).toEqual({ input: 0, cached: 0, cacheWrite: 0, output: 0 });
  });

  it("takes the cached tokens out of OpenAI's input count", () => {
    expect(openAiTokens({ input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 800 } })).toEqual({ input: 200, cached: 800, cacheWrite: 0, output: 50 });
    expect(openAiTokens(null)).toEqual({ input: 0, cached: 0, cacheWrite: 0, output: 0 });
  });
});

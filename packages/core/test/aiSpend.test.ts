import { describe, expect, it } from "vitest";
import { aiBudgetFor, aiCost, priceOf, usd } from "../src/aiSpend";

const tokens = (t: Partial<{ input: number; cached: number; cacheWrite: number; output: number }>) => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, ...t });

describe("what an AI answer costs", () => {
  it("prices what was read, cached and written", () => {
    // Sonnet 5.5: $2 in, $10 out, $0.10 from the cache, a cache write 1.25× input.
    expect(aiCost("claude-sonnet-5-5", tokens({ input: 1_000_000 }))).toBeCloseTo(2);
    expect(aiCost("claude-sonnet-5-5", tokens({ output: 100_000 }))).toBeCloseTo(1);
    expect(aiCost("claude-sonnet-5-5", tokens({ cached: 1_000_000, cacheWrite: 1_000_000 }))).toBeCloseTo(0.1 + 2.5);
  });

  it("charges the long-prompt price past its threshold", () => {
    expect(aiCost("claude-haiku-5-5", tokens({ input: 100_000, output: 1_000_000 }))).toBeCloseTo(0.01 + 0.5);
    expect(aiCost("claude-haiku-5-5", tokens({ input: 60_000, cached: 50_000, output: 1_000_000 }))).toBeCloseTo(0.03 + 0.0025 + 2.5);
    expect(aiCost("gpt-6.1-sol", tokens({ input: 300_000 }))).toBeCloseTo(1.2);
  });

  it("knows a dated name of a listed model, and prices one it doesn't know as the dearest", () => {
    expect(priceOf("gpt-6.1-sol-2026-11-04")).toBe(priceOf("gpt-6.1-sol"));
    expect(priceOf("gpt-6.1-solar")).toBe(priceOf("gpt-6-astra"));
    expect(aiCost("some-new-model", tokens({ output: 1_000_000 }))).toBe(50);
  });
});

describe("how much a person may spend on AI a month", () => {
  const assistants = { budgets: { roles: { office: 20, field_crew: 0 }, people: { ola: 50, fay: -1 } } };

  it("is their own budget, else their role's, else none", () => {
    expect(aiBudgetFor(assistants, "office", "ola")).toBe(50);
    expect(aiBudgetFor(assistants, "office", "oscar")).toBe(20);
    expect(aiBudgetFor(assistants, "field_crew", "fay")).toBe(0);
    expect(aiBudgetFor(assistants, "estimator", "eve")).toBeNull();
    expect(aiBudgetFor(null, "office", "ola")).toBeNull();
  });

  it("never limits the owner", () => {
    expect(aiBudgetFor({ budgets: { people: { dora: 1 } } }, "owner", "dora")).toBeNull();
  });

  it("is shown in US dollars", () => {
    expect(usd(4.2)).toBe("$4.20");
    expect(usd(0.004)).toBe("$0.00");
  });
});

/**
 * Home's setup checklist (features/home/SetupCard.tsx): the price list counts as set up once it's
 * the business's own, and measuring is only offered for work priced by area or length.
 */
import { describe, expect, it } from "vitest";
import { priceListState, setupChecklist } from "../src/features/home/SetupCard";

const made = "2026-11-01T10:00:00.000+00:00";
const item = (unit: string, extra: Partial<{ formula: string | null; created_at: string; updated_at: string }> = {}) => ({
  unit, formula: null, created_at: "2026-11-01T10:00:01.000+00:00", updated_at: "2026-11-01T10:00:01.000+00:00", ...extra,
});

describe("the setup checklist's price list step", () => {
  it("waits while the price list is still the starter one", () => {
    expect(priceListState(made, [item("hr"), item("visit")]).prices).toBe(false);
    expect(priceListState(made, []).prices).toBe(false);
  });

  it("is done once an item is changed, or one is added later", () => {
    expect(priceListState(made, [item("hr", { updated_at: "2026-11-02T09:00:00.000+00:00" })]).prices).toBe(true);
    expect(priceListState(made, [item("ea", { created_at: "2026-11-03T09:00:00.000+00:00", updated_at: "2026-11-03T09:00:00.000+00:00" })]).prices).toBe(true);
  });

  it("offers measuring only when something is priced by area, length or a formula", () => {
    expect(priceListState(made, [item("hr"), item("ea"), item("visit")]).measures).toBe(false);
    for (const unit of ["sq ft", "SqFt", "ft", "square", "ton", "sq yd"]) expect(priceListState(made, [item(unit)]).measures).toBe(true);
    expect(priceListState(made, [item("ea", { formula: "area_sqft * 0.05" })]).measures).toBe(true);
  });

  it("works from the few items Home reads: the one changed last, the one added last, and one priced by measuring", () => {
    const changed = item("hr", { updated_at: "2026-11-02T09:00:00.000+00:00" });
    const added = item("visit");
    expect(priceListState(made, [changed, added, item("sq ft")])).toEqual({ prices: true, measures: true });
    // Nothing priced by measuring: the database finds none, so there's no third.
    expect(priceListState(made, [item("hr"), item("visit")])).toEqual({ prices: false, measures: false });
  });
});

describe("standalone onboarding", () => {
  const initial = { prices: false, team: false, client: false, options: false, measures: false, measured: false };
  const session = { role: "owner", company: { settings: {} }, permissions: [] } as unknown as Parameters<typeof setupChecklist>[0];

  it("starts with prices and clients without any external account steps", () => {
    const steps = setupChecklist(session, initial);
    expect(steps.map((s) => s.key)).toEqual(["prices", "client", "logo", "team", "options"]);
    expect(steps[0]?.detail).toContain("$0");
  });

  it("leaves team and logo setup to administrators", () => {
    const steps = setupChecklist({ ...session, role: "office" }, { ...initial, prices: true });
    expect(steps.map((s) => s.key)).toEqual(["prices", "client", "options"]);
    expect(steps[0]?.done).toBe(true);
  });
});

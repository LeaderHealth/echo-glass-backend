import { describe, expect, it } from "vitest";
import { aiLimitFor, MONEY_AREAS, underLimit } from "../src/assistants";
import { CHAT_LEVELS_UNDER } from "../src/assistantChat";

describe("what each role may do with AI", () => {
  const set = { roles: { office: "changes", crew_lead: "ask", field_crew: "off", estimator: "nonsense" } };

  it("reads the limit an owner or admin set, and Full access where none is", () => {
    expect(aiLimitFor(set, "office")).toBe("changes");
    expect(aiLimitFor(set, "crew_lead")).toBe("ask");
    expect(aiLimitFor(set, "field_crew")).toBe("off");
    expect(aiLimitFor(set, "estimator")).toBe("full");
    expect(aiLimitFor(set, "admin")).toBe("full");
    expect(aiLimitFor(null, "field_crew")).toBe("full");
  });

  it("never limits the owner, and never lets a sub in", () => {
    expect(aiLimitFor({ roles: { owner: "off" } }, "owner")).toBe("full");
    expect(aiLimitFor(null, "subcontractor")).toBe("off");
  });

  it("holds a connected assistant to it", () => {
    expect(underLimit({ level: "full", areas: [] }, "full")).toEqual({ level: "full", areas: [] });
    expect(underLimit({ level: "full", areas: [] }, "ask")).toEqual({ level: "read", areas: [] });
    expect(underLimit({ level: "areas", areas: ["clients", "quotes"] }, "changes")).toEqual({ level: "areas", areas: ["clients"] });
    // Full access becomes every area but money, and chosen areas never delete.
    const full = underLimit({ level: "full_no_money", areas: [] }, "changes");
    expect(full.level).toBe("areas");
    expect(full.areas).toContain("schedule");
    expect(full.areas.some((a) => MONEY_AREAS.includes(a))).toBe(false);
    expect(underLimit({ level: "read", areas: [] }, "changes")).toEqual({ level: "read", areas: [] });
  });

  it("leaves the chat the levels up to it", () => {
    expect(CHAT_LEVELS_UNDER.off).toEqual([]);
    expect(CHAT_LEVELS_UNDER.ask.at(-1)).toBe("ask");
    expect(CHAT_LEVELS_UNDER.changes).not.toContain("full");
    expect(CHAT_LEVELS_UNDER.full.at(-1)).toBe("full");
  });
});

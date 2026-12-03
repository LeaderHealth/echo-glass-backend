import { ASSISTANT_TOOL_LABELS } from "@crewtavo/core";
import { CHAT_REACHES_OUT, chatAlwaysAsks, FULL_ACCESS_ASKS, runsWithoutAsking } from "@crewtavo/core/assistantChat";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/assistant-tools";
import { CHANGE_SUMMARY, changeDetails, changeLabel, chatAccessFor, chatModels, chatToolDefs, questionNote } from "../src/services/assistantChat";
import type { Env } from "../src/env";

describe("what the AI chat may do without asking", () => {
  it("asks about everything at Ask first, and about deleting and money at Make changes", () => {
    expect(runsWithoutAsking({ level: "ask", areas: [] }, "clients")).toBe(false);
    expect(runsWithoutAsking({ level: "changes", areas: [] }, "clients")).toBe(true);
    expect(runsWithoutAsking({ level: "changes", areas: [] }, "clients", true)).toBe(false);
    expect(runsWithoutAsking({ level: "changes", areas: [] }, "quotes")).toBe(false);
    expect(runsWithoutAsking({ level: "areas", areas: ["schedule"] }, "schedule")).toBe(true);
    expect(runsWithoutAsking({ level: "areas", areas: ["schedule"] }, "clients")).toBe(false);
    expect(runsWithoutAsking({ level: "full", areas: [] }, "invoices", true)).toBe(true);
    expect(runsWithoutAsking({ level: "read", areas: [] }, "clients")).toBe(false);
  });

  it("below Full access, asks before what reaches people outside the business, and before turning a rule on", () => {
    // Each is a tool that changes something, by the name it has now.
    for (const name of [...CHAT_REACHES_OUT, ...FULL_ACCESS_ASKS, "save_automation"]) expect(TOOLS[name]?.area, name).toBeTruthy();
    for (const level of ["ask", "changes", "areas"] as const) {
      expect(chatAlwaysAsks(level, "send_quote", {}), level).toBe(true);
      expect(chatAlwaysAsks(level, "save_automation", { name: "Thanks", enabled: true }), level).toBe(true);
    }
    expect(chatAlwaysAsks("changes", "save_campaign", {})).toBe(false);
    expect(chatAlwaysAsks("changes", "save_automation", { name: "Thanks" })).toBe(false);
  });

  it("at Full access, asks only before sending a campaign", () => {
    expect(chatAlwaysAsks("full", "send_campaign", {})).toBe(true);
    for (const tool of ["send_quote", "send_invoice", "create_social_post", "invite_person"]) expect(chatAlwaysAsks("full", tool, {}), tool).toBe(false);
    expect(chatAlwaysAsks("full", "save_automation", { enabled: true })).toBe(false);
  });

  it("never gives more than the person's role, and only looks when the company says so", () => {
    expect(chatAccessFor({ level: "areas", areas: ["schedule", "team", "invoices"] }, "crew_lead", [], false)).toEqual({ level: "areas", areas: ["schedule"] });
    expect(chatAccessFor({ level: "full", areas: [] }, "owner", [], true)).toEqual({ level: "read", areas: [] });
  });

  it("goes no further than the limit set for the person's role", () => {
    const office = ["sales", "invoices"] as const;
    expect(chatAccessFor({ level: "full", areas: [] }, "office", [...office], false, "ask")).toEqual({ level: "ask", areas: [] });
    expect(chatAccessFor({ level: "full", areas: [] }, "office", [...office], false, "changes")).toEqual({ level: "changes", areas: [] });
    // Chosen areas under Make changes leave money out.
    expect(chatAccessFor({ level: "areas", areas: ["clients", "quotes", "invoices"] }, "office", [...office], false, "changes")).toEqual({ level: "areas", areas: ["clients"] });
    expect(chatAccessFor({ level: "ask", areas: [] }, "field_crew", [], false, "read")).toEqual({ level: "read", areas: [] });
    expect(chatAccessFor({ level: "read", areas: [] }, "office", [...office], false, "full")).toEqual({ level: "read", areas: [] });
  });
});

describe("the tools the chat offers", () => {
  const defs = chatToolDefs();

  it("offers every tool as an object, without a company to pick, and asks every change to say what it does", () => {
    expect(defs).toHaveLength(Object.keys(TOOLS).length);
    for (const def of defs) {
      const props = def.schema.properties as Record<string, unknown>;
      expect(def.schema.type, def.name).toBe("object");
      expect(props.company_id, def.name).toBeUndefined();
      expect(def.schema.$schema, def.name).toBeUndefined();
      if (TOOLS[def.name]!.area) expect(def.schema.required, def.name).toContain(CHANGE_SUMMARY);
      else expect(props[CHANGE_SUMMARY], def.name).toBeUndefined();
    }
    // The same words each time, so the services' caches hold.
    expect(chatToolDefs()).toBe(defs);
  });

  it("names each change as something to do", () => {
    for (const [name, t] of Object.entries(TOOLS)) {
      if (!t.area) continue;
      const label = changeLabel(name);
      expect(label, name).not.toBe(ASSISTANT_TOOL_LABELS[name]);
      expect(label.split(" ")[0], name).not.toMatch(/ed$/);
    }
    expect(changeLabel("create_client")).toBe("Add a client");
  });

  it("shows a change's details in words, without ids or what it says about itself", () => {
    expect(
      changeDetails({
        job_id: "0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f",
        crew: "Marco's crew",
        starts_at: "2026-12-04T13:00",
        lines: [{ name: "Gutters", price: 1200 }, { name: "Downspouts", price: 529 }],
        notify: true,
        property: { line1: "418 Birch Ln", city: "Springfield", gate_code: "1234" },
        [CHANGE_SUMMARY]: "Schedule it",
      }),
    ).toEqual([
      ["Crew", "Marco's crew"],
      ["Starts at", "2026-12-04T13:00"],
      ["Lines", "Gutters · 1200\nDownspouts · 529"],
      ["Notify", "Yes"],
      ["Property", "418 Birch Ln, Springfield, Gate code: 1234"],
    ]);
  });
});

describe("what the chat is told with each question", () => {
  it("says when, who, what's open and what it may change", () => {
    const note = questionNote({
      now: new Date("2026-12-03T15:05:00Z"),
      timezone: "America/Chicago",
      name: "Dana",
      role: "owner",
      company: "Smith Lawn",
      access: { level: "areas", areas: ["schedule"] },
      context: { kind: "job", id: "0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f", label: "Job #1042 · Smith roof repair" },
    });
    expect(note).toContain("Thursday, December 3, 2026 at 9:05 AM (America/Chicago)");
    expect(note).toContain("Dana, Owner at Smith Lawn");
    expect(note).toContain("They have Job #1042 · Smith roof repair open (job 0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f).");
    expect(note).toContain("The areas: Schedule.");
  });
});

describe("the models offered", () => {
  it("offers Claude's with a Claude key and the company's ChatGPT models with an OpenAI key, starting with the company's service", () => {
    const env = {} as Env;
    const both = chatModels(env, { claude: { apiKey: "k" }, chatgpt: { apiKey: "o", settings: { model: "gpt-x", models: [{ slug: "gpt-x", display_name: "GPT X" }] } }, preferred: "chatgpt" });
    expect(both.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-x"]);
    expect(both.model).toBe("gpt-x");
    expect(chatModels(env, { claude: { apiKey: "k" }, chatgpt: null, preferred: "claude" }).model).toBe("claude-sonnet-5-5");
    expect(chatModels({ AI_MODEL: "claude-own" } as Env, { claude: { apiKey: "k" }, chatgpt: null, preferred: "claude" }).model).toBe("claude-own");
    expect(chatModels(env, { claude: null, chatgpt: null, preferred: "claude" })).toEqual({ models: [], model: null });
  });
});

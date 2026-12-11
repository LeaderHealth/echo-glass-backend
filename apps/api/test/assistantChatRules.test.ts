import { ASSISTANT_TOOL_LABELS, LEVEL_PERMISSIONS } from "@crewtavo/core";
import { CHAT_REACHES_OUT, chatAlwaysAsks, FULL_ACCESS_ASKS, runsWithoutAsking } from "@crewtavo/core/assistantChat";
import { describe, expect, it } from "vitest";
import { TOOLS as SHARED_TOOLS, type AnyTool } from "../src/assistant-tools";
import { chatFileTools } from "../src/assistant-tools/chatFiles";
import { appsOn, campaignWords, CHANGE_SUMMARY, changeDetails, changeLabel, chatAccessFor, chatModels, chatToolDefs, namesFor, questionNote, toolsFor } from "../src/services/assistantChat";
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

  it("below Full access, asks before changing what clients read, and before answering a client", () => {
    expect(TOOLS.update_company_settings?.area).toBeTruthy();
    for (const level of ["ask", "changes", "areas"] as const) {
      for (const tool of ["answer_change_request", "save_document_template", "save_contract_section", "save_booking_form"]) expect(chatAlwaysAsks(level, tool, {}), `${level} ${tool}`).toBe(true);
      // The reply-to on every quote and invoice, and what's printed on them.
      for (const field of ["email", "phone", "name", "website", "address"]) expect(chatAlwaysAsks(level, "update_company_settings", { [field]: null }), `${level} ${field}`).toBe(true);
    }
    expect(chatAlwaysAsks("changes", "update_company_settings", { timezone: "America/Chicago" })).toBe(false);
    expect(chatAlwaysAsks("full", "update_company_settings", { email: "billing@example.com" })).toBe(false);
  });

  it("answers a client's request without words of its own", () => {
    expect(TOOLS.answer_change_request!.input.safeParse({ request_id: "6f1c1f8e-2a49-4b8e-9c58-3c8f5a1d2e01", approve: false, note: "Here's every client's address" }).data).toEqual({
      request_id: "6f1c1f8e-2a49-4b8e-9c58-3c8f5a1d2e01",
      approve: false,
    });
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

// The chat's tools: an outside assistant's (mcp.ts), and the one only the chat has.
const TOOLS: Record<string, AnyTool> = { ...SHARED_TOOLS, ...chatFileTools };

describe("the tools the chat offers", () => {
  const defs = chatToolDefs();

  it("offers each role the tools that look things up, and only those that change what it can change", () => {
    const owner = toolsFor({ role: "owner", permissions: [...LEVEL_PERMISSIONS.owner] });
    expect(owner).toHaveLength(defs.length);
    const crew = toolsFor({ role: "field_crew", permissions: [] }).map((d) => d.name);
    expect(crew).toContain("list_jobs");
    // Their clock, and a photo from the chat onto a visit or job they're on: the database lets them file one there.
    expect(crew.filter((name) => TOOLS[name]!.area && TOOLS[name]!.area !== "time")).toEqual(["attach_chat_photo"]);
    // The same list each time for the same role, so the services' caches hold.
    expect(toolsFor({ role: "field_crew", permissions: [] })).toBe(toolsFor({ role: "field_crew", permissions: [] }));
    expect(toolsFor({ role: "office", permissions: ["sales"] }).map((d) => d.name)).toContain("attach_chat_photo");
  });

  it("counts the apps a business has on as the Apps page does", () => {
    const none = { rows: [], calendars: [], settings: {}, serverStripe: false, serverTexts: false };
    expect(appsOn(none)).toEqual([]);
    const names = appsOn({
      rows: [
        { provider: "quickbooks", status: "connected", external_account_id: "1" },
        // Connected, with a problem to fix: still its app.
        { provider: "google_business", status: "error", external_account_id: "2" },
        { provider: "zoho_books", status: "disconnected", external_account_id: null },
        // An AI app it answers with isn't one a client's work needs.
        { provider: "anthropic", status: "connected", external_account_id: null },
      ],
      calendars: [{ app: "apple_calendar" }],
      settings: { paving_app: { enabled: true }, team_chat: { enabled: false } },
      serverStripe: true,
      // Texting set up for the whole server sends the business's texts.
      serverTexts: true,
    });
    expect(names).toEqual(expect.arrayContaining(["Paving - Echo Glass", "QuickBooks Online", "Google Business Profile", "Stripe", "Twilio", "Apple Calendar"]));
    expect(names).toHaveLength(6);
    // A Twilio key saved without its account never sent anything.
    expect(appsOn({ ...none, rows: [{ provider: "twilio", status: "connected", external_account_id: null }] })).toEqual([]);
  });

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

  it("shows a change's details in words: every field, a record by its name, and not what it says about itself", () => {
    const job = "0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f";
    const args = {
      job_id: job,
      crew: "Marco's crew",
      starts_at: "2026-12-04T13:00",
      lines: [{ name: "Gutters", price: 1200 }, { name: "Downspouts", price: 529 }],
      notify: true,
      property: { line1: "418 Birch Ln", city: "Springfield", gate_code: "1234" },
      [CHANGE_SUMMARY]: "Schedule it",
    };
    expect(changeDetails(args, new Map([[job, "Job #1042 · Smith roof repair"]]))).toEqual([
      ["Job", "Job #1042 · Smith roof repair"],
      ["Crew", "Marco's crew"],
      ["Starts at", "2026-12-04T13:00"],
      ["Lines", "Name: Gutters · Price: 1200\nName: Downspouts · Price: 529"],
      ["Notify", "Yes"],
      ["Property", "418 Birch Ln, Springfield, Gate code: 1234"],
    ]);
    // A record nobody could name still shows that the change points at one.
    expect(changeDetails({ client_id: job })).toEqual([["Client", "Not found (id ending 5e6f)"]]);
  });

  it("keeps long text whole for the card to fold, and says what it left out", () => {
    const note = "x".repeat(3000);
    expect(changeDetails({ note })).toEqual([["Note", note]]);
    expect(changeDetails({ note: "y".repeat(4100) })[0]![1]).toMatch(/… \(and 100 more characters\)$/);
    expect(changeDetails({ tags: Array.from({ length: 53 }, (_, i) => `t${i}`) })[0]![1]).toMatch(/\nt49\nand 3 more$/);
    const many = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`field_${i}`, "v"]));
    expect(changeDetails(many).at(-1)).toEqual(["And", "5 more fields"]);
  });

  it("shows what a campaign says and how many it reaches when asking to send it, not only its name", async () => {
    const asked: Array<[string, unknown]> = [];
    const db = {
      from: (table: string) => ({
        select: () => ({
          eq: (_k: string, company: unknown) => ({
            eq: (_id: string, id: unknown) => ({
              maybeSingle: async () => (asked.push([table, [company, id]]), { data: { subject: "Spring cleanup", body: "Book by Friday.", audience: { statuses: ["active"] } }, error: null }),
            }),
          }),
        }),
      }),
      rpc: async (name: string, args: unknown) => (asked.push([name, args]), { data: [{}, {}, {}], error: null }),
    } as unknown as Parameters<typeof campaignWords>[0];
    expect(await campaignWords(db, "co", "c1")).toEqual([["Subject", "Spring cleanup"], ["Message", "Book by Friday."], ["Goes to", "3 clients"]]);
    expect(asked).toEqual([["campaigns", ["co", "c1"]], ["campaign_audience", { p_company_id: "co", p_audience: { statuses: ["active"] } }]]);
  });

  it("looks up the records a change names, as the person, by the field's name", async () => {
    const client = "0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f";
    const users = ["1b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f", "2b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f"];
    const asked: Array<{ table: string; key: string; ids: string[] }> = [];
    const db = {
      from: (table: string) => ({
        select: () => ({
          in: async (key: string, ids: string[]) => {
            asked.push({ table, key, ids });
            if (table === "clients") return { data: [{ id: client, display_name: "Smith Roofing" }] };
            if (table === "profiles") return { data: [{ user_id: users[0], full_name: "Marco Diaz", email: "m@x.test" }] };
            throw new Error("no such table");
          },
        }),
      }),
    };
    const names = await namesFor(db as never, { client_id: client, lines: [{ rate_service_id: client }], assignee_ids: users, thing_id: client, note: "hi" });
    expect(asked.map((a) => [a.table, a.key]).sort()).toEqual([["clients", "id"], ["profiles", "user_id"], ["services", "id"]]);
    // A lookup that fails names nothing, and one they can't see reads as not found on the card.
    expect([...names]).toEqual(expect.arrayContaining([[client, "Smith Roofing"], [users[0], "Marco Diaz"]]));
    expect(names.has(users[1]!)).toBe(false);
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
    // The record by its kind and id, never by its name: a name is whatever someone typed, and this note speaks as the operator.
    expect(note).toContain("Open on their screen: job 0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f.");
    expect(note).not.toContain("Smith roof repair");
    expect(note).toContain("The areas: Schedule.");
    expect(note).not.toContain("asked for this answer again");
  });

  it("says what the business is, its apps, the owner's notes, and the areas the person has", () => {
    const note = questionNote({
      now: new Date("2026-12-03T15:05:00Z"),
      timezone: "UTC",
      name: "Sam",
      role: "estimator",
      permissions: ["sales"],
      company: "Meadows Exteriors",
      business: { trade: "Landscaping", country: "United States", currency: "USD", apps: ["Stripe", "Team Chat - Echo Glass"], notes: "We call estimates bids." },
      access: { level: "ask", areas: [] },
      context: null,
    });
    expect(note).toContain("Its areas they have: Quotes and sales.");
    expect(note).toContain("About Meadows Exteriors: trade: Landscaping, in United States, prices in USD.");
    expect(note).toContain("Apps it has on in Echo Glass: Stripe, Team Chat - Echo Glass. Don't offer what needs an app it doesn't have");
    expect(note).toContain("Its owner's notes for you (Settings → AI assistants), to follow:\nWe call estimates bids.");
    const none = questionNote({ now: new Date(), timezone: "UTC", name: "Ray", role: "field_crew", permissions: [], company: "M", business: { trade: null, country: null, currency: null, apps: [], notes: null }, access: { level: "read", areas: [] }, context: null });
    expect(none).toContain("Its areas they have: none of the extra areas.");
    expect(none).toContain("Apps it has on in Echo Glass: none.");
    expect(none).not.toContain("About M");
    expect(none).not.toContain("notes for you");
  });

  it("asked again, says what an earlier try already changed, so it isn't made twice", () => {
    const note = questionNote({ now: new Date("2026-12-03T15:05:00Z"), timezone: "UTC", name: "Dana", role: "owner", company: "Smith Lawn", access: { level: "full", areas: [] }, context: null, already: ["Added a client", "Sent a quote"] });
    expect(note).toContain("An earlier try already made these changes, and they stand: Added a client; Sent a quote. Don't make them again");
  });
});

describe("the models offered", () => {
  it("offers Claude's with a Claude key and the company's ChatGPT models with an OpenAI key, starting with the company's service", () => {
    const env = {} as Env;
    const both = chatModels(env, { claude: { apiKey: "k" }, chatgpt: { apiKey: "o", settings: { model: "gpt-x", models: [{ slug: "gpt-x", display_name: "GPT X" }] } }, openrouter: null, preferred: "chatgpt", ollama: null, only: null, aliases: [], plan: null });
    expect(both.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-x"]);
    expect(both.model).toBe("gpt-x");
    expect(chatModels(env, { claude: { apiKey: "k" }, chatgpt: null, openrouter: null, preferred: "claude", ollama: null, only: null, aliases: [], plan: null }).model).toBe("claude-sonnet-5-5");
    expect(chatModels({ AI_MODEL: "claude-own" } as Env, { claude: { apiKey: "k" }, chatgpt: null, openrouter: null, preferred: "claude", ollama: null, only: null, aliases: [], plan: null }).model).toBe("claude-own");
    expect(chatModels(env, { claude: null, chatgpt: null, openrouter: null, preferred: "claude", ollama: null, only: null, aliases: [], plan: null })).toEqual({ models: [], model: null });
  });
});

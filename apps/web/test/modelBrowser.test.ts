import type { ChatModel } from "@crewtavo/core/assistantChat";
import { describe, expect, it } from "vitest";
import { modelGroups } from "../src/features/assistant/ModelBrowser";
import { modelContext, modelFor, modelPrice, withRecent, type AssistantOptions, type ChatPrefs } from "../src/features/assistant/data";

const model = (id: string, name: string, maker: string, price: ChatModel["price"] = { in: 1, out: 4 }): ChatModel => ({ id, service: "openrouter", name, about: "", maker, context: 200_000, price });
// The most used first, as the server sends them.
const all = [model("acme/a", "Alpha", "Acme"), model("bolt/b", "Bravo", "Bolt"), model("acme/c", "Charlie (free)", "Acme", { in: 0, out: 0 }), ...Array.from({ length: 8 }, (_, i) => model(`cord/m${i}`, `Model ${i}`, "Cord"))];

describe("the model picker's list", () => {
  it("shows the person's recent ones, the most used, then each maker's, the makers of the most used first", () => {
    const groups = modelGroups(all, [model("bolt/b", "Bravo, as it was named", "Bolt"), model("gone/x", "Gone", "Gone")], "");
    expect(groups.map((g) => [g.title, g.models.length])).toEqual([["Recent", 1], ["Most used this week", 8], ["Acme", 2], ["Bolt", 1], ["Cord", 8]]);
    // A recent one shows as it is now; one OpenRouter no longer has is left out.
    expect(groups[0]!.models[0]!.name).toBe("Bravo");
  });

  it("lists Ollama's models as a group of their own, and never among OpenRouter's most used", () => {
    const local: ChatModel = { id: "ollama:qwen3:8b", service: "ollama", name: "qwen3:8b", about: "8B · On your own server", cant: ["pdfs"] };
    const groups = modelGroups([local, ...all], [local], "");
    expect(groups.map((g) => [g.title, g.models.length])).toEqual([["Recent", 1], ["Most used this week", 8], ["Ollama", 1], ["Acme", 2], ["Bolt", 1], ["Cord", 8]]);
    expect(groups[1]!.models.some((m) => m.service === "ollama")).toBe(false);
    expect(modelGroups([local, ...all], [], "ollama qwen").flatMap((g) => g.models.map((m) => m.id))).toEqual(["ollama:qwen3:8b"]);
    // No price to show: asking a computer of your own costs nothing.
    expect(modelPrice(local)).toBe("");
  });

  it("narrows by every word typed, in the name, the maker or the id", () => {
    expect(modelGroups(all, [], "acme free").flatMap((g) => g.models.map((m) => m.id))).toEqual(["acme/c"]);
    expect(modelGroups(all, [], "CORD m3")[0]).toMatchObject({ title: "1 model", mixed: true });
    expect(modelGroups(all, [], "nothing like it")).toEqual([]);
  });

  it("says a price a person can read, and how much conversation fits", () => {
    expect(modelPrice({ price: { in: 3, out: 15 } })).toBe("$3 in · $15 out");
    expect(modelPrice({ price: { in: 0.8, out: 3.1 } })).toBe("$0.80 in · $3.10 out");
    expect(modelPrice({ price: { in: 0.075, out: 0.3 } })).toBe("$0.075 in · $0.30 out");
    expect(modelPrice({ price: { in: 0.051, out: 2.5 } })).toBe("$0.051 in · $2.50 out");
    expect(modelPrice({ price: { in: 0, out: 0 } })).toBe("Free");
    expect(modelPrice({ price: null })).toBe("Price varies");
    expect([modelContext(1_000_000), modelContext(200_000), modelContext(1_048_576), modelContext(0)]).toEqual(["1M", "200K", "1M", ""]);
  });

  it("asks with a model picked from the full list only while OpenRouter is still installed", () => {
    const menu: ChatModel[] = [{ id: "claude-sonnet-5-5", service: "claude", name: "Sonnet 5.5", about: "" }];
    const options = { models: menu, model: "claude-sonnet-5-5", more_models: 380 } as AssistantOptions;
    const picked = model("cord/m7", "Model 7", "Cord");
    const prefs: ChatPrefs = { model: "cord/m7", thinking: "standard", access: { level: "ask", areas: [] }, recent: withRecent([model("acme/a", "Alpha", "Acme")], picked) };
    expect(prefs.recent.map((m) => m.id)).toEqual(["cord/m7", "acme/a"]);
    expect(modelFor(prefs, options)?.id).toBe("cord/m7");
    expect(modelFor(prefs, { ...options, more_models: 0 })?.id).toBe("claude-sonnet-5-5");
  });
});

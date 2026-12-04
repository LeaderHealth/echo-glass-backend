/**
 * The Assistant is listed (the sidebar's link, search, the top bar's button) only once there's an AI
 * for it to answer with, and it's on for the person: features/assistant/data.ts useAssistantOffered.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { assistantKeys, useAssistantOffered, type AssistantOptions } from "../src/features/assistant/data";

vi.mock("../src/lib/session", () => ({ useSession: () => ({ company: { id: "co" } }) }));

const options = (off_reason: string | null): AssistantOptions => ({ on: true, off_reason, read_only: false, limit: "full", models: [], model: null, areas: [], name: null });

function offered(known: AssistantOptions | null, enabled = true): boolean {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (known) client.setQueryData(assistantKeys.options("co"), known);
  let answer = false;
  const Probe = () => {
    answer = useAssistantOffered(enabled);
    return null;
  };
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  return answer;
}

describe("whether the Assistant is listed", () => {
  it("is once the business has an AI and it's on for the person", () => {
    expect(offered(options(null))).toBe(true);
  });

  it("isn't with no AI added in Apps, with AI turned off, or before either is known", () => {
    expect(offered(options("AI isn't turned on yet. An admin can add a Claude or OpenAI key on the Apps page."))).toBe(false);
    expect(offered(options("AI assistants are turned off for this company."))).toBe(false);
    expect(offered(null)).toBe(false);
  });

  it("never is for a sub, whatever was remembered", () => {
    expect(offered(options(null), false)).toBe(false);
  });
});

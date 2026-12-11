/**
 * Crewtavo's own help: the docs on crewtavo.com, read as Markdown (the list of pages from its
 * llms.txt, then a page). Only that site is reached, and nothing about the company or person
 * goes with the ask, only the page's name.
 */
import { z } from "zod";
import { tool } from "./tool";

const SITE = "https://crewtavo.com";
const PAGE = /^[a-z0-9-]+(\/[a-z0-9-]+)*$/;
const PAGE_CHARS = 40_000;
const KEPT_MS = 60 * 60_000;

export interface DocsPage {
  page: string;
  title: string;
  about: string;
}

/** The docs pages listed in llms.txt: "- [Title](https://crewtavo.com/docs/<page>.md): what it covers". */
export function docsPages(llms: string): DocsPage[] {
  const out: DocsPage[] = [];
  for (const m of llms.matchAll(/^- \[([^\]]+)\]\(https:\/\/crewtavo\.com\/docs\/([a-z0-9/-]+)\.md\)(?::\s*(.*))?$/gm)) {
    const about = (m[3] ?? "").trim();
    out.push({ page: m[2]!, title: m[1]!, about: about.length > 220 ? `${about.slice(0, 217)}…` : about });
  }
  return out;
}

// shortcut: kept per server process for an hour, so a docs change reaches a running chat within the hour.
const kept = new Map<string, { at: number; text: string }>();

async function read(path: string): Promise<string> {
  const hit = kept.get(path);
  if (hit && Date.now() - hit.at < KEPT_MS) return hit.text;
  let response: Response;
  try {
    response = await fetch(`${SITE}${path}`, { signal: AbortSignal.timeout(10_000), headers: { Accept: "text/markdown, text/plain" } });
  } catch {
    throw new Error("Echo Glass's help site didn't answer. Answer from what you know, and say so.");
  }
  if (response.status === 404) throw new Error("There's no help page by that name. Call read_crewtavo_docs without a page for the list.");
  if (!response.ok) throw new Error("Echo Glass's help site didn't answer. Answer from what you know, and say so.");
  const text = await response.text();
  kept.set(path, { at: Date.now(), text });
  return text;
}

export const helpTools = {
  read_crewtavo_docs: tool({
    description:
      "Echo Glass's own help docs (crewtavo.com/docs): how a screen or feature works, where a setting is, how to set something up. Without page: the list of pages, each with what it covers. With page: that page in full. Use it for how-to questions about Echo Glass before answering from memory, and link the person to the page (https://crewtavo.com/docs/<page>/). It describes the latest Echo Glass, which may be newer than this one.",
    input: z.object({
      page: z.string().trim().regex(PAGE, "A page from the list, like billing/invoices").max(120).optional().describe('A page from the list, like "billing/invoices". Leave out for the list.'),
    }),
    run: async (_ctx, a) => {
      if (!a.page) return { pages: docsPages(await read("/llms.txt")) };
      const text = await read(`/docs/${a.page}.md`);
      return { page: a.page, url: `${SITE}/docs/${a.page}/`, text: text.length > PAGE_CHARS ? `${text.slice(0, PAGE_CHARS)}\n\n(The rest is on the page.)` : text };
    },
  }),
};

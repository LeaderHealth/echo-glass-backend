import { describe, expect, it } from "vitest";
import { docsPages, helpTools } from "../src/assistant-tools/help";

describe("Crewtavo's help docs", () => {
  it("lists the docs pages from llms.txt, and nothing else it links", () => {
    const llms = [
      "5. Run one test job: https://crewtavo.com/docs/getting-started/run-your-first-job/",
      "- [Set up Crewtavo on Railway](https://crewtavo.com/docs/getting-started/set-up-on-railway.md): Create a free Railway account.",
      "- [Invoices](https://crewtavo.com/docs/billing/invoices.md)",
      "- [All of it](https://crewtavo.com/llms-full.txt)",
      `- [Long](https://crewtavo.com/docs/a/b.md): ${"x".repeat(400)}`,
    ].join("\n");
    const pages = docsPages(llms);
    expect(pages.map((p) => p.page)).toEqual(["getting-started/set-up-on-railway", "billing/invoices", "a/b"]);
    expect(pages[0]).toEqual({ page: "getting-started/set-up-on-railway", title: "Set up Crewtavo on Railway", about: "Create a free Railway account." });
    expect(pages[1]!.about).toBe("");
    expect(pages[2]!.about).toHaveLength(218);
  });

  it("takes only a page name, never an address or a path out of the docs", () => {
    const input = helpTools.read_crewtavo_docs.input;
    expect(input.safeParse({ page: "billing/invoices" }).success).toBe(true);
    expect(input.safeParse({}).success).toBe(true);
    for (const page of ["../admin", "https://evil.example/x", "billing//invoices", "billing/invoices.md", "/billing"]) expect(input.safeParse({ page }).success).toBe(false);
  });
});

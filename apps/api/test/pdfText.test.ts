/**
 * A contract's words in the PDF (pdf/richText.ts): its formatting read a tag at a time, and how
 * long that takes and how deep it goes on whatever a page sends, closed or not.
 */
import { describe, expect, it } from "vitest";
import { richText, type Run } from "../src/pdf/richText";

/** The words of the runs, formatting aside. */
const words = (runs: Run[]): string => runs.map((r) => r.t).join("");

describe("a contract's words in the PDF", () => {
  it("reads bold, italic, lists and character references", () => {
    const runs = richText("We stand behind our <strong>workmanship</strong> &amp; materials.");
    expect(words(runs)).toBe("We stand behind our workmanship & materials.");
    expect(runs).toEqual([{ t: "We stand behind our " }, { t: "workmanship", b: true }, { t: " & materials." }]);
    expect(words(richText("<ol><li>One</li><li>Two <em>more</em></li></ol>"))).toBe("1. One\n2. Two more");
    expect(richText("<u>a</u><s>b</s><em><strong>c</strong></em>")).toEqual([{ t: "a", u: true }, { t: "b", s: true }, { t: "c", i: true, b: true }]);
  });

  it("passes over a lone \"<\" and keeps the words after it", () => {
    expect(words(richText("a < b <strong>c</strong>"))).toBe("a  b c");
  });

  it("keeps a plain section's line breaks", () => {
    expect(words(richText("One\nTwo", true))).toBe("One\nTwo");
    expect(words(richText("One\nTwo"))).toBe("One Two");
  });

  it("takes time in step with what it's sent, however its tags are left open", () => {
    const sent = [
      // A "<" with no ">" after it: each was read to the end.
      "<a".repeat(100_000),
      // Closing tags of formatting that isn't open: each looked through everything open.
      "<b>".repeat(30_000) + "x" + "</i>".repeat(30_000),
      "<b><i>".repeat(20_000) + "x" + "</u>".repeat(40_000),
    ];
    for (const html of sent) {
      const started = performance.now();
      richText(html);
      expect(performance.now() - started, html.slice(0, 12)).toBeLessThan(1000);
    }
  });

  it("nests formatting and lists only so deep", () => {
    const nested = richText(`${"<b><i>".repeat(5_000)}deep${"</i></b>".repeat(5_000)} after`);
    expect(words(nested)).toBe("deep after");
    expect(nested).toEqual([{ t: "deep", b: true, i: true }, { t: " after" }]);
    // Each item's indent stops growing: the words don't grow with every list opened.
    const items = words(richText(`${"<ul>".repeat(20_000)}${"<li>x</li>".repeat(20_000)}`));
    expect(items.length).toBeLessThan(20_000 * 60);
  });
});

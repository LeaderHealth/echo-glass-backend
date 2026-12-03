/**
 * A contract's paragraph as runs of text for the PDF's template (document.typ): the cleaned HTML of
 * contractBlocks (apps/web lib/html), so strong, em, u, s and br, and in a list item or quote,
 * paragraphs and lists. Read a tag at a time, with no HTML parser (the server has none); any other
 * tag leaves its words alone. What a page sends to print can be anything, so reading it takes time
 * in step with its length, however its tags are (or aren't) closed and nested.
 */

/** Words and how they look: bold (ink on the clause's gray), italic, underlined, struck through. A "\n" in them is a line break. */
export interface Run {
  t: string;
  b?: true;
  i?: true;
  u?: true;
  s?: true;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Text with its character references read: "&amp;" -> "&", "&#8217;" -> "’". */
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
  });
}

/** What each inline tag does to its words. */
const INLINE: Record<string, "b" | "i" | "u" | "s"> = { strong: "b", b: "b", em: "i", i: "i", u: "u", s: "s" };

/** Tags that start on a line of their own. */
const BLOCK = new Set(["p", "div", "ul", "ol", "li", "h3", "h4", "blockquote"]);

/**
 * How deep formatting and lists go: further in, words keep the formatting they have and items the
 * indent. A contract never goes near it.
 */
const MAX_DEPTH = 12;

/** A tag (to its ">", or a "<" that has none before the next "<"), or the words up to the next tag. */
const TOKENS = /<[^<>]*>|[^<]+/g;

/** Runs of text for `html`. `keepBreaks` keeps the line breaks of plain text (a section written without formatting). */
export function richText(html: string, keepBreaks = false): Run[] {
  /** The inline tags open, innermost last. */
  const stack: string[] = [];
  /** How many of each inline tag are open, so a closing tag that has none open is passed over at once. */
  const open = new Map<string, number>();
  const lists: Array<{ ordered: boolean; n: number }> = [];
  const runs: Run[] = [];
  let last = "";
  const write = (text: string) => {
    const run: Run = { t: text };
    for (const tag of stack) run[INLINE[tag]!] = true;
    const before = runs[runs.length - 1];
    // Next to words that look the same: one run.
    if (before && before.b === run.b && before.i === run.i && before.u === run.u && before.s === run.s) before.t += text;
    else runs.push(run);
    last = text;
  };

  for (const token of html.match(TOKENS) ?? []) {
    if (token[0] !== "<") {
      const text = keepBreaks ? decode(token) : decode(token).replace(/\s+/g, " ");
      if (!last) {
        const trimmed = text.replace(/^\s+/, "");
        if (trimmed) write(trimmed);
      } else if (text) write(last.endsWith("\n") ? text.replace(/^ +/, "") : text);
      continue;
    }
    const tag = /^<(\/)?([a-z0-9]+)/i.exec(token);
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (name === "br") write("\n");
    else if (tag[1]) {
      if (name === "ul" || name === "ol") lists.pop();
      if (INLINE[name] && open.get(name)) {
        // The innermost one open: every tag above it is closed with it.
        while (stack.length) {
          const closed = stack.pop()!;
          open.set(closed, open.get(closed)! - 1);
          if (closed === name) break;
        }
      }
    } else {
      if (BLOCK.has(name) && last && !last.endsWith("\n")) write("\n");
      if (name === "ul" || name === "ol") lists.push({ ordered: name === "ol", n: 0 });
      const list = lists[lists.length - 1];
      if (name === "li" && list) write(`${"    ".repeat(Math.min(lists.length, MAX_DEPTH) - 1)}${list.ordered ? `${++list.n}.` : "•"} `);
      if (INLINE[name] && stack.length < MAX_DEPTH) {
        stack.push(name);
        open.set(name, (open.get(name) ?? 0) + 1);
      }
    }
  }
  return runs.filter((r) => r.t);
}

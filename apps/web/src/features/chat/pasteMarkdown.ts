/**
 * Formatting copied from somewhere else, pasted into Team chat's box as the Markdown a message is
 * written in (core chatBlocks): bold, italics, strikethrough, code, links, headings, quotes, bulleted
 * and numbered lists and code blocks, from a web page, an AI chat's answer, Google Docs, Word, Apple
 * Notes or an email. What a message can't show (tables, pictures, colours, sizes) comes in as its
 * words. A copy with no formatting, and one that is Markdown already (an AI chat's Copy button),
 * pastes as it is.
 *
 * Words that would read as formatting keep their marks as words ("\*note"), web addresses aside, and
 * so does a line that would start a list, quote or heading it wasn't ("1\. In the morning"). Italics
 * are written with _ (with * inside a word), so they sit next to and around bold unambiguously.
 * Code copied from an editor (monospace lines kept as written) becomes a code block.
 */
import { CHAT_MAX_CHARS } from "@crewtavo/core/chat";

/** What's read of the copy: DOMParser's nodes in the browser, a stand-in in tests. */
export interface PastedNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  textContent: string | null;
  childNodes: ArrayLike<PastedNode>;
  getAttribute?: (name: string) => string | null;
}

interface Marks {
  b: boolean;
  i: boolean;
  s: boolean;
}
type Run =
  | { kind: "text"; text: string; marks: Marks }
  | { kind: "code"; text: string; marks: Marks }
  | { kind: "link"; href: string; runs: Run[]; marks: Marks }
  | { kind: "break" };
type Block =
  /** `tight`: a line of its own rather than a paragraph (a <div> per line, as Apple Notes and email write). */
  | { kind: "para"; runs: Run[]; tight?: boolean }
  /** An empty line between lines (<div><br></div>). */
  | { kind: "gap" }
  | { kind: "heading"; level: number; runs: Run[] }
  | { kind: "item"; ordered: boolean; n: number; depth: number; runs: Run[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: Block[] };

const ELEMENT = 1;
const TEXT = 3;
const PLAIN: Marks = { b: false, i: false, s: false };
/** Italics are a stand-in until the line is written: _ around words, * inside one (lines()). */
const ITALIC = "\u0001";
const MARK: Record<keyof Marks, string> = { b: "**", i: ITALIC, s: "~~" };
/** What a message has no words from: pictures, players and form controls. */
const SKIP = new Set(["SCRIPT", "STYLE", "HEAD", "TITLE", "META", "LINK", "TEMPLATE", "NOSCRIPT", "SVG", "IMG", "PICTURE", "VIDEO", "AUDIO", "CANVAS", "IFRAME", "OBJECT", "EMBED", "SELECT", "OPTION", "INPUT", "TEXTAREA"]);
/** Elements that start a line of their own. */
const BLOCKS = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "FIGCAPTION", "ADDRESS", "DL", "DT", "DD", "DETAILS", "SUMMARY", "FORM", "FIELDSET", "CENTER", "TABLE", "THEAD", "TBODY", "TFOOT", "CAPTION", "HR", "BODY", "HTML"]);
const WORD = /[\p{L}\p{N}]/u;
/** What a backslash keeps as a word in a message (core chatInline). */
const ESCAPABLE = /[\\`*_~[\]()#>+\-.!|]/;
const MONOSPACE = /monospace|consolas|menlo|monaco|courier|fira code|jetbrains|source code|sf mono|cascadia|ubuntu mono|dejavu sans mono|lucida console/;
const WEB_ADDRESS = /https?:\/\/[^\s<>"']+/g;
const SAFE_HREF = /^(?:https?:\/\/|mailto:|tel:)/i;
/** Plain text that's Markdown already: a code fence, **bold**, [a link](https://…) or a # heading. */
const MARKDOWN = /```|\*\*[^\s*][^*\n]*\*\*|\[[^\]\n]{1,1000}\]\((?:https?:|mailto:|tel:)|^ {0,3}#{1,3} \S/m;
/** How deep a list is shown indented: deeper items line up with the last. */
const MOST_INDENTED = 3;

/**
 * The Markdown to paste for a copy (`root`: its parsed HTML's body; `text`: its plain text), or null
 * to paste as usual: there's no formatting in it a message can show, or its text is Markdown already.
 */
export function pastedMarkdown(root: PastedNode, text: string): string | null {
  // Far more than a message holds pastes as it is, cut to fit by the box.
  if (text.length > CHAT_MAX_CHARS * 2 || MARKDOWN.test(text)) return null;
  const reader = new Reader(0);
  reader.children(root, PLAIN);
  reader.flush();
  if (!reader.formatted && !reader.blocks.some(marked)) return null;
  const markdown = blocksText(reader.blocks).trim();
  return markdown || null;
}

class Reader {
  blocks: Block[] = [];
  runs: Run[] = [];
  /** Whether it held formatting that isn't marks on words: a heading, list, quote, code or link. */
  formatted = false;
  constructor(readonly depth: number) {}

  /** Ends the paragraph being read, if it has words. */
  flush(tight = false) {
    if (this.runs.some(hasWords)) this.blocks.push({ kind: "para", runs: this.runs, tight });
    this.runs = [];
  }

  children(node: PastedNode, marks: Marks) {
    for (const child of Array.from(node.childNodes)) this.node(child, marks);
  }

  /** What a node's children make on their own (a list item's, a quote's, a link's), at `depth`. */
  inside(node: PastedNode, marks: Marks, depth = this.depth): Block[] {
    const inner = new Reader(depth);
    inner.children(node, marks);
    inner.flush();
    this.formatted ||= inner.formatted;
    return inner.blocks;
  }

  node(node: PastedNode, marks: Marks) {
    if (node.nodeType === TEXT) {
      const text = (node.nodeValue ?? "").replace(/\s+/g, " ");
      if (text) this.runs.push({ kind: "text", text, marks });
      return;
    }
    if (node.nodeType !== ELEMENT) return;
    const tag = node.nodeName.toUpperCase();
    const style = styleOf(node);
    // Word's bullet or number before a list paragraph's words is read with the paragraph, below.
    if (SKIP.has(tag) || node.getAttribute?.("hidden") != null || style.display === "none" || style["mso-list"] === "ignore") return;
    if (tag === "BR") return void this.runs.push({ kind: "break" });

    // A code block; or code copied from an editor like VS Code: monospace lines kept as written.
    const editor = BLOCKS.has(tag) && /^pre/.test(style["white-space"] ?? "") && MONOSPACE.test(style["font-family"] ?? "");
    if (tag === "PRE" || editor) {
      this.flush();
      const text = codeOf(node);
      if (text.trim()) {
        this.blocks.push({ kind: "code", text });
        this.formatted = true;
      }
      return;
    }
    const heading = /^H([1-6])$/.exec(tag);
    if (heading) {
      this.flush();
      // A heading is bold already: bold inside it (Google Docs marks every word so) isn't marked again.
      const runs = unbold(joined(this.inside(node, marks)));
      if (runs.some(hasWords)) {
        this.blocks.push({ kind: "heading", level: Number(heading[1]), runs });
        this.formatted = true;
      }
      return;
    }
    if (tag === "UL" || tag === "OL") {
      this.flush();
      let n = Number(node.getAttribute?.("start")) || 1;
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === ELEMENT && child.nodeName.toUpperCase() === "LI") this.item(child, tag === "OL", n++, marks);
        else this.node(child, marks);
      }
      this.flush();
      return;
    }
    if (tag === "LI") return this.item(node, false, 1, marks);
    // Word writes a list as paragraphs, each with its level and the bullet or number it shows.
    const wordList = /level(\d+)/i.exec(style["mso-list"] ?? "");
    if (wordList && (tag === "P" || tag === "DIV" || /^H[1-6]$/.test(tag))) {
      this.flush();
      const glyph = (find(node, (n) => styleOf(n)["mso-list"] === "ignore")?.textContent ?? "").replace(/\s+/g, "");
      const number = /^(\d{1,3})[.)]$/.exec(glyph);
      this.blocks.push({ kind: "item", ordered: Boolean(number), n: number ? Number(number[1]) : 1, depth: this.depth + Number(wordList[1]) - 1, runs: joined(this.inside(node, marks)) });
      this.formatted = true;
      return;
    }
    if (tag === "BLOCKQUOTE") {
      this.flush();
      const blocks = this.inside(node, marks);
      if (blocks.length) {
        this.blocks.push({ kind: "quote", blocks });
        this.formatted = true;
      }
      return;
    }
    if (tag === "TR") {
      // A table's row on a line, its cells between dots.
      this.flush();
      let first = true;
      for (const cell of Array.from(node.childNodes)) {
        if (cell.nodeType !== ELEMENT) continue;
        const runs = joined(this.inside(cell, marks), " ");
        if (!runs.some(hasWords)) continue;
        if (!first) this.runs.push({ kind: "text", text: " · ", marks: PLAIN });
        this.runs.push(...runs);
        first = false;
      }
      this.flush(true);
      return;
    }
    if (tag === "A") {
      const href = (node.getAttribute?.("href") ?? "").trim();
      if (!SAFE_HREF.test(href)) return this.children(node, marks);
      const runs = joined(this.inside(node, PLAIN), " ");
      this.runs.push({ kind: "link", href, runs, marks });
      if (plainText(runs).trim() !== href) this.formatted = true;
      return;
    }
    if (tag === "CODE" || tag === "KBD" || tag === "SAMP" || tag === "TT") {
      const text = (node.textContent ?? "").replace(/\s+/g, " ");
      if (text.trim() && !text.includes("`")) {
        this.runs.push({ kind: "code", text, marks });
        this.formatted = true;
      } else if (text) this.runs.push({ kind: "text", text, marks });
      return;
    }

    const next = { ...marks };
    if (tag === "B" || tag === "STRONG") next.b = true;
    if (tag === "I" || tag === "EM") next.i = true;
    if (tag === "S" || tag === "DEL" || tag === "STRIKE") next.s = true;
    // Google Docs and Word mark words with their style; Docs wraps a whole copy in a <b> that isn't bold.
    const weight = style["font-weight"];
    if (weight) next.b = /^(bold|bolder|[6-9]00)$/.test(weight) || (next.b && !/^(normal|lighter|[1-5]00)$/.test(weight));
    if (style["font-style"]) next.i = /italic|oblique/.test(style["font-style"]);
    if (/line-through/.test(style["text-decoration"] ?? style["text-decoration-line"] ?? "")) next.s = true;

    if (BLOCKS.has(tag)) {
      this.flush();
      this.children(node, next);
      if (tag === "DIV" && this.runs.length && this.runs.every((r) => !hasWords(r))) {
        this.runs = [];
        this.blocks.push({ kind: "gap" });
      } else this.flush(tag === "DIV");
    } else this.children(node, next);
  }

  /** A list item: its own words, then the lists, quotes and code inside it, one level deeper. */
  item(node: PastedNode, ordered: boolean, n: number, marks: Marks) {
    this.flush();
    this.formatted = true;
    const runs: Run[] = [];
    const after: Block[] = [];
    for (const block of this.inside(node, marks, this.depth + 1)) {
      if (block.kind === "gap") continue;
      if ((block.kind === "para" || block.kind === "heading") && !after.length) {
        if (runs.length) runs.push({ kind: "break" });
        runs.push(...block.runs);
      } else after.push(block);
    }
    this.blocks.push({ kind: "item", ordered, n, depth: this.depth, runs }, ...after);
  }
}

/** A node's style attribute, by property: "font-weight" → "700". */
function styleOf(node: PastedNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (node.getAttribute?.("style") ?? "").split(";")) {
    const at = part.indexOf(":");
    if (at > 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).replace(/!important/i, "").trim().toLowerCase();
  }
  return out;
}

function find(node: PastedNode, test: (n: PastedNode) => boolean): PastedNode | null {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType !== ELEMENT) continue;
    if (test(child)) return child;
    const deeper = find(child, test);
    if (deeper) return deeper;
  }
  return null;
}

/**
 * A code block's lines: its <code>'s when it has one, so a copy-code bar's words stay out. An
 * editor's lines are each a <div>, its empty ones a <br>.
 */
function codeOf(pre: PastedNode): string {
  const code = find(pre, (n) => n.nodeName.toUpperCase() === "CODE") ?? pre;
  let out = "";
  const walk = (n: PastedNode) => {
    if (n.nodeType === TEXT) out += n.nodeValue ?? "";
    if (n.nodeType !== ELEMENT || SKIP.has(n.nodeName.toUpperCase())) return;
    const tag = n.nodeName.toUpperCase();
    if (tag === "BR") return void (out += "\n");
    const block = BLOCKS.has(tag);
    if (block && out && !out.endsWith("\n")) out += "\n";
    for (const child of Array.from(n.childNodes)) walk(child);
    if (block && out && !out.endsWith("\n")) out += "\n";
  };
  for (const child of Array.from(code.childNodes)) walk(child);
  return out.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/^\n+|\s+$/g, "");
}

const hasWords = (run: Run) => (run.kind === "text" ? run.text.trim() !== "" : run.kind !== "break");
const marked = (block: Block): boolean =>
  block.kind === "quote" ? block.blocks.some(marked) : "runs" in block && block.runs.some((r) => r.kind !== "break" && (r.marks.b || r.marks.i || r.marks.s));
const plainText = (runs: Run[]): string => runs.map((r) => (r.kind === "break" ? " " : r.kind === "link" ? plainText(r.runs) : r.text)).join("");
const unbold = (runs: Run[]): Run[] => runs.map((r) => (r.kind === "break" ? r : r.kind === "link" ? { ...r, marks: { ...r.marks, b: false }, runs: unbold(r.runs) } : { ...r, marks: { ...r.marks, b: false } }));

/** Blocks' words as one run of lines (`between`: what goes between blocks), for a heading, list item, link or cell. */
function joined(blocks: Block[], between: " " | "break" = "break"): Run[] {
  const out: Run[] = [];
  for (const block of blocks) {
    if (block.kind === "gap") continue;
    const runs = block.kind === "quote" ? joined(block.blocks, between) : block.kind === "code" ? [{ kind: "code" as const, text: block.text.replace(/\s+/g, " "), marks: PLAIN }] : block.runs;
    if (out.length) out.push(between === " " ? { kind: "text", text: " ", marks: PLAIN } : { kind: "break" });
    out.push(...(between === " " ? runs.map((r): Run => (r.kind === "break" ? { kind: "text", text: " ", marks: PLAIN } : r)) : runs));
  }
  return out;
}

/** Words with what would read as formatting kept as words (\* \` \_ \~\~ \\), but not in a web address. */
function escapeWords(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(WEB_ADDRESS)) {
    out += escapePlain(text.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  return out + escapePlain(text.slice(last));
}
/**
 * Only what could read as formatting: a * or _ with a space on both sides can't open or close a mark
 * (one at either end of the words might, next to a mark), nor can _ inside a word; ~ only doubled;
 * a backslash only before what it would keep as a word.
 */
function escapePlain(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    const before = text[at - 1];
    const after = text[at + 1];
    const loose = before !== undefined && after !== undefined && /\s/.test(before) && /\s/.test(after);
    if (c === "`") out += "\\`";
    else if (c === "*") out += loose ? c : "\\*";
    else if (c === "_") out += loose || (WORD.test(before ?? "") && WORD.test(after ?? "")) ? c : "\\_";
    else if (c === "~") out += before === "~" || after === "~" ? "\\~" : c;
    else if (c === "\\") out += after === undefined || ESCAPABLE.test(after) ? "\\\\" : c;
    else out += c;
  }
  return out;
}

/** A line's start that would read as a heading, quote or list it wasn't, kept as words. */
function escapeStart(line: string): string {
  return line.replace(/^(#{1,6}(?=\s|$)|>|[-+](?=\s|$))/, "\\$1").replace(/^(\d{1,3})(?=[.)](\s|$))/, "$1\\");
}

/**
 * Runs as Markdown lines: marks open just before words and close just after them (never across a
 * space or a line), in the order they were opened, so **a *b* c** comes out as it reads.
 */
function lines(runs: Run[]): string[] {
  const out: string[] = [];
  let line = "";
  let open: Array<keyof Marks> = [];
  let space = false;
  const moveTo = (target: Marks) => {
    let keep = 0;
    while (keep < open.length && target[open[keep]]) keep += 1;
    for (let k = open.length - 1; k >= keep; k--) line += MARK[open[k]];
    open = open.slice(0, keep);
  };
  const words = (shown: string, marks: Marks, before: boolean, after: boolean) => {
    moveTo(marks);
    if (line && (space || before)) line += " ";
    for (const m of ["b", "i", "s"] as const) {
      if (marks[m] && !open.includes(m)) {
        line += MARK[m];
        open.push(m);
      }
    }
    line += shown;
    space = after;
  };
  const end = () => {
    moveTo(PLAIN);
    out.push(italics(line));
    line = "";
    space = false;
  };
  for (const run of runs) {
    if (run.kind === "break") {
      end();
      continue;
    }
    if (run.kind === "link") {
      const inner = lines(run.runs).join(" ").replace(/[[\]]/g, "").trim();
      const href = run.href.replace(/\)/g, "%29").replace(/\s/g, "%20");
      // Words or an address too long for a link (core chatInline) come as the words, then the address.
      const shown = !inner || inner === run.href ? href : inner.length > 1000 || href.length > 2000 ? `${inner} ${href}` : `[${inner}](${href})`;
      words(shown, run.marks, false, false);
      continue;
    }
    const [, before, core, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(run.text)!;
    if (!core) {
      space ||= Boolean(line);
      continue;
    }
    words(run.kind === "code" ? `\`${core}\`` : escapeWords(core), run.marks, Boolean(before), Boolean(after));
  }
  end();
  return out;
}

/**
 * A line's italics written out: _ around words, so they can sit beside bold (**a**_b_) and hold it
 * (_a **b** c_); * where they start or end inside a word, which _ can't (*un*done).
 */
function italics(line: string): string {
  if (!line.includes(ITALIC)) return line;
  const at: number[] = [];
  for (let i = line.indexOf(ITALIC); i !== -1; i = line.indexOf(ITALIC, i + 1)) at.push(i);
  const chars = line.split("");
  // Pairs, as italics never sit inside italics.
  for (let k = 0; k + 1 < at.length; k += 2) {
    const inWord = WORD.test(line[at[k] - 1] ?? "") || WORD.test(line[at[k + 1] + 1] ?? "");
    chars[at[k]] = chars[at[k + 1]] = inWord ? "*" : "_";
  }
  return chars.join("").replaceAll(ITALIC, "*");
}

function blocksText(blocks: Block[]): string {
  let out = "";
  let previous: Block | null = null;
  let gap = false;
  const tight = (b: Block) => b.kind === "para" && b.tight;
  for (const block of blocks) {
    if (block.kind === "gap") {
      gap = true;
      continue;
    }
    const text = blockText(block);
    if (!text) continue;
    if (previous) out += !gap && ((previous.kind === "item" && block.kind === "item") || (tight(previous) && tight(block))) ? "\n" : "\n\n";
    out += text;
    previous = block;
    gap = false;
  }
  return out;
}

function blockText(block: Exclude<Block, { kind: "gap" }>): string {
  switch (block.kind) {
    case "para":
      return lines(block.runs).map((l) => escapeStart(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
    case "heading": {
      const words = lines(block.runs).join(" ").trim();
      return words ? `${"#".repeat(Math.min(block.level, 3))} ${words}` : "";
    }
    case "item": {
      // A message's lists don't nest: an item inside another goes on its own line under it, with its
      // number or a ◦ as words, so the outer list keeps its own numbers.
      const indent = block.depth ? "   " + "  ".repeat(Math.min(block.depth - 1, MOST_INDENTED)) : "";
      const marker = block.depth ? (block.ordered ? `${block.n}\\. ` : "◦ ") : block.ordered ? `${block.n}. ` : "- ";
      const [first = "", ...rest] = lines(block.runs).map((l) => l.trim()).filter(Boolean);
      return [`${indent}${marker}${escapeStart(first)}`, ...rest.map((l) => `${indent}   ${escapeStart(l)}`)].join("\n");
    }
    case "code":
      // A line of the code that would end the block early starts with an unseen space.
      return `\`\`\`\n${block.text.replace(/^(\s*)```/gm, "$1\u200b```")}\n\`\`\``;
    case "quote":
      return blocksText(block.blocks)
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
  }
}

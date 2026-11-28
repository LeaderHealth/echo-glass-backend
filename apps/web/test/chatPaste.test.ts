import { chatBlocks } from "@crewtavo/core/chat";
import { describe, expect, it } from "vitest";
import { pastedMarkdown, type PastedNode } from "../src/features/chat/pasteMarkdown";

// The browser parses a copy with DOMParser; these tests read well-formed HTML with a small stand-in.
const ENTITIES: Record<string, string> = { nbsp: "\u00a0", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const VOID = new Set(["br", "hr", "img", "meta", "input", "link"]);
function parse(html: string): PastedNode {
  const element = (name: string, attrs: Record<string, string>): PastedNode & { childNodes: PastedNode[] } => {
    const node = {
      nodeType: 1,
      nodeName: name.toUpperCase(),
      nodeValue: null,
      childNodes: [] as PastedNode[],
      getAttribute: (n: string) => attrs[n] ?? null,
      get textContent(): string {
        return node.childNodes.map((c) => c.textContent ?? "").join("");
      },
    };
    return node;
  };
  const root = element("body", {});
  const stack = [root];
  const tokens = /<!--[\s\S]*?-->|<!\[[^\]]*\]>|<\/([\w:]+)\s*>|<([\w:]+)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/g;
  for (const m of html.matchAll(tokens)) {
    if (m[1]) {
      const at = stack.map((n) => n.nodeName).lastIndexOf(m[1].toUpperCase());
      if (at > 0) stack.length = at;
    } else if (m[2]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[3] ?? "").matchAll(/([\w:-]+)(?:=("([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = a[3] ?? a[4] ?? a[5] ?? "";
      const node = element(m[2], attrs);
      stack.at(-1)!.childNodes.push(node);
      if (!VOID.has(m[2].toLowerCase())) stack.push(node);
    } else if (m[4]) {
      const text = m[4].replace(/&(#?\w+);/g, (all, name: string) => ENTITIES[name] ?? all);
      stack.at(-1)!.childNodes.push({ nodeType: 3, nodeName: "#text", nodeValue: text, textContent: text, childNodes: [] });
    }
  }
  return root;
}
const paste = (html: string, text = "") => pastedMarkdown(parse(html), text);

describe("pasting formatted words into Team chat", () => {
  it("brings Google Docs' bold, italics, strikethrough, lists and headings, not its wrapper", () => {
    const docs =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b">' +
      '<p dir="ltr" style="line-height:1.38;margin-top:0pt;"><span style="font-size:11pt;font-weight:700;">Gate code</span><span style="font-size:11pt;font-weight:400;"> is 4411, </span><span style="font-style:italic;">not</span><span> 4410</span></p>' +
      '<ul style="margin-top:0;"><li dir="ltr"><p dir="ltr"><span>Load truck 3</span></p></li><li><p><span style="text-decoration:line-through;">Gas</span></p></li></ul>' +
      '<h2 dir="ltr"><span style="font-size:16pt;font-weight:700;">Notes</span></h2></b>';
    expect(paste(docs, "Gate code is 4411, not 4410\nLoad truck 3\nGas\nNotes")).toBe("**Gate code** is 4411, _not_ 4410\n\n- Load truck 3\n- ~~Gas~~\n\n## Notes");
  });

  it("brings an AI chat's answer selected on the page, without its copy-code button", () => {
    const answer =
      "<h3>Steps</h3><ol><li><p><strong>Edge</strong> the beds</p></li><li><p>Mow at <code>3.5 in</code></p></li></ol>" +
      '<pre><div class="bar"><span>bash</span><button>Copy code</button></div><div><code>npm run build\nnpm test\n</code></div></pre>' +
      '<p>See <a href="https://example.com/a_b">the guide</a>.</p>';
    expect(paste(answer, "Steps\nEdge the beds")).toBe("### Steps\n\n1. **Edge** the beds\n2. Mow at `3.5 in`\n\n```\nnpm run build\nnpm test\n```\n\nSee [the guide](https://example.com/a_b).");
  });

  it("reads Word's lists, written as paragraphs with their own bullets and numbers", () => {
    const word =
      "<p class=MsoListParagraphCxSpFirst style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span style='font:7.0pt \"Times New Roman\"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]><b>Load</b> the trailer<o:p></o:p></p>" +
      "<p class=MsoListParagraphCxSpMiddle style='mso-list:l0 level2 lfo1'><span style='mso-list:Ignore'>o<span>&nbsp;</span></span>Straps<o:p></o:p></p>" +
      "<p class=MsoNormal style='mso-list:l1 level1 lfo2'><span style='mso-list:Ignore'>3.<span>&nbsp;</span></span>Third</p>";
    expect(paste(word)).toBe("- **Load** the trailer\n   ◦ Straps\n3. Third");
  });

  it("keeps Apple Notes' and email's one line per row, and their empty lines", () => {
    expect(paste("<div><b>Monday</b></div><div>Mow Elm St</div><div>Edge Oak Ave</div><div><br></div><div>Tuesday</div>")).toBe("**Monday**\nMow Elm St\nEdge Oak Ave\n\nTuesday");
  });

  it("leaves a copy alone when there's no formatting, or it's Markdown already", () => {
    expect(paste("<div>Just words</div><div>on two lines</div>", "Just words\non two lines")).toBeNull();
    expect(paste('<span style="color:red;font-size:20px">Big red words</span>')).toBeNull();
    expect(paste('<p><a href="https://example.com">https://example.com</a></p>')).toBeNull();
    expect(paste("<p><strong>Gate</strong> code</p>", "**Gate** code")).toBeNull();
    expect(paste("<h2>Notes</h2>", "## Notes")).toBeNull();
    expect(paste("<pre>a</pre>", "```\na\n```")).toBeNull();
  });

  it("keeps marks that are words as words, and lines that would start a list or heading", () => {
    const md = paste("<p><b>Note:</b> 5 * 3 = 15, file_name, _under_ and https://x.co/a_b*c ~~old~~ `tick` \\o/ C:\\</p><p>1. Not a list</p><p># not a heading</p><p>- nor this</p>");
    expect(md).toBe("**Note:** 5 * 3 = 15, file_name, \\_under\\_ and https://x.co/a_b*c \\~\\~old\\~\\~ \\`tick\\` \\o/ C:\\\\\n\n1\\. Not a list\n\n\\# not a heading\n\n\\- nor this");
    const blocks = chatBlocks(md!);
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "paragraph", "paragraph", "paragraph"]);
    expect(JSON.stringify(blocks[0])).toContain("5 * 3 = 15, file_name, _under_ and ");
    expect(JSON.stringify(blocks[0])).toContain("~~old~~ `tick` \\\\o/ C:\\\\");
  });

  it("opens and closes marks around the words, never around spaces, and nests them", () => {
    expect(paste("<p><b>bold <i>both</i> </b>plain</p>")).toBe("**bold _both_** plain");
    expect(paste("<p><b>Hel</b><b>lo</b> <em> there </em>!</p>")).toBe("**Hello** _there_ !");
    expect(paste("<p><s>gone</s> <b><i>both</i></b></p>")).toBe("~~gone~~ **_both_**");
    const [para] = chatBlocks(paste("<p><b>bold <i>both</i> </b>plain</p>")!);
    expect(para).toEqual({
      kind: "paragraph",
      lines: [[{ kind: "bold", children: [{ kind: "text", text: "bold " }, { kind: "italic", children: [{ kind: "text", text: "both" }] }] }, { kind: "text", text: " plain" }]],
    });
  });

  it("writes italics so they read right beside and around bold, and inside a word", () => {
    const shown = (html: string) => chatBlocks(paste(html)!)[0];
    expect(paste("<p><em>Please <strong>do not</strong> park</em></p>")).toBe("_Please **do not** park_");
    expect(shown("<p><em>Please <strong>do not</strong> park</em></p>")).toEqual({
      kind: "paragraph",
      lines: [[{ kind: "italic", children: [{ kind: "text", text: "Please " }, { kind: "bold", children: [{ kind: "text", text: "do not" }] }, { kind: "text", text: " park" }] }]],
    });
    expect(paste("<p><b>a</b><i>b</i> and <i>x</i><b>y</b></p>")).toBe("**a**_b_ and _x_**y**");
    expect(shown("<p><b>a</b><i>b</i> and <i>x</i><b>y</b></p>")).toEqual({
      kind: "paragraph",
      lines: [[
        { kind: "bold", children: [{ kind: "text", text: "a" }] },
        { kind: "italic", children: [{ kind: "text", text: "b" }] },
        { kind: "text", text: " and " },
        { kind: "italic", children: [{ kind: "text", text: "x" }] },
        { kind: "bold", children: [{ kind: "text", text: "y" }] },
      ]],
    });
    expect(paste("<p>un<i>believ</i>able, <b>done</b></p>")).toBe("un*believ*able, **done**");
    expect(shown("<p>un<i>believ</i>able, <b>done</b></p>")).toMatchObject({ lines: [[{ text: "un" }, { kind: "italic" }, { text: "able, " }, { kind: "bold" }]] });
  });

  it("keeps a mention copied from Crewtavo, and a heading's #", () => {
    expect(paste("<p>Hey <button>@Marcus Reyes</button>, <b>gate</b> code</p>")).toBe("Hey @Marcus Reyes, **gate** code");
    expect(paste("<h2>Learn C#</h2>")).toBe("## Learn C#");
    expect(chatBlocks("## Learn C#")).toEqual([{ kind: "heading", children: [{ kind: "text", text: "Learn C#" }] }]);
  });

  it("makes code copied from an editor a code block, kept as written", () => {
    const vscode =
      "<div style=\"color: #d4d4d4;background-color: #1e1e1e;font-family: Consolas, 'Courier New', monospace;font-weight: normal;font-size: 14px;line-height: 19px;white-space: pre;\">" +
      '<div><span style="color: #6a9955;font-style: italic;">// note *x*</span></div><br><div><span style="color: #c586c0;">  if</span><span> (a) {</span></div></div>';
    expect(paste(vscode, "// note *x*\n\n  if (a) {")).toBe("```\n// note *x*\n\n  if (a) {\n```");
    // Blank lines in code stay, and a line of the code that would end the block early doesn't.
    const md = paste("<p><b>Run:</b></p><pre>a\n\n\n\nb\n```\nc</pre>")!;
    expect(md).toBe("**Run:**\n\n```\na\n\n\n\nb\n\u200b```\nc\n```");
    expect(chatBlocks(md)[1]).toEqual({ kind: "code", text: "a\n\n\n\nb\n\u200b```\nc" });
  });

  it("brings links that go somewhere safe, and only the words of others", () => {
    expect(paste('<p><b>Map:</b> <a href="https://maps.example/x">the yard</a> or <a href="javascript:alert(1)">this</a> or <a href="/jobs/7">job 7</a></p>')).toBe(
      "**Map:** [the yard](https://maps.example/x) or this or job 7",
    );
    expect(paste('<p><a href="https://example.com/a (b)"><b>Bold</b> [link]</a></p>')).toBe("[**Bold** link](https://example.com/a%20(b%29)");
    expect(paste('<p><b>See</b> <a href="mailto:pat@example.com">pat@example.com</a></p>')).toBe("**See** [pat@example.com](mailto:pat@example.com)");
  });

  it("reads nested lists, quotes and tables", () => {
    expect(paste("<ul><li>One<ul><li>Sub</li></ul></li><li>Two</li></ul>")).toBe("- One\n   ◦ Sub\n- Two");
    // A numbered list inside another keeps the outer one's numbers.
    const nested = paste("<ol><li>One<ol><li>a</li><li>b</li></ol></li><li>Two</li></ol>")!;
    expect(nested).toBe("1. One\n   1\\. a\n   2\\. b\n2. Two");
    expect(chatBlocks(nested)).toEqual([
      { kind: "list", ordered: true, start: 1, items: [[{ kind: "text", text: "One\n1. a\n2. b" }], [{ kind: "text", text: "Two" }]] },
    ]);
    expect(paste('<ol start="4"><li>Four</li><li>Five</li></ol>')).toBe("4. Four\n5. Five");
    expect(paste("<blockquote><p>They said <b>call first</b></p></blockquote><p>ok</p>")).toBe("> They said **call first**\n\nok");
    expect(paste("<table><tr><th><b>Item</b></th><th>Qty</th></tr><tr><td>Mulch</td><td>3</td></tr></table>")).toBe("**Item** · Qty\nMulch · 3");
    const blocks = chatBlocks(paste("<ul><li>One<ul><li>Sub</li></ul></li><li>Two</li></ul>")!);
    expect(blocks).toEqual([{ kind: "list", ordered: false, start: 1, items: [[{ kind: "text", text: "One\n◦ Sub" }], [{ kind: "text", text: "Two" }]] }]);
  });

  it("leaves out what a message has no words from", () => {
    expect(paste('<p><b>Done</b><img src="x.png" alt="photo"><script>alert(1)</script><style>p{}</style><span hidden>secret</span><span style="display:none">hid</span></p>')).toBe("**Done**");
  });
});

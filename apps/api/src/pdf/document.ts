/**
 * The estimate or invoice as its PDF's template (document.typ) draws it: every word, date, amount and
 * picture worked out here, so the template only lays them out. A PDF prints on the whole sheet, so
 * the business's own letterhead cut full width reaches the paper's edges, with no browser header or
 * footer (Safari's can't be turned off).
 *
 * It draws what EstimateDocument draws, from the same data and helpers. Sizes are in the CSS px of
 * EstimateDocument's 816 × 1056 px page (793.7 × 1122.5 on A4, the paper outside the US and Canada),
 * which the template turns into points, so the two look the same. The template decides the pages:
 * the letterhead on the first, the running header on the rest, the footer and "Page 2 of 3" on every one.
 *
 * Two copies of the layout: a change to what the pages show or how goes here and in document.typ,
 * and in EstimateDocument (its .tsx and .module.css). The tests check the words and where key things
 * land, not that the two look alike.
 */
import { companySignatureLabel, documentColor, letterheadSrc, ownLetterhead, printsFullSheet, type LetterheadPicture, type TemplateSettings } from "@crewtavo/core/documents";
import { dateTag } from "@crewtavo/core/regional";
// The pages' own measurements, words and contract blocks (apps/web), so the PDF is drawn as they are.
import { contractBlocks } from "../../../web/src/lib/html";
import { BODY_INSET, BODY_PAD_BOTTOM, BODY_PAD_TOP, PAGE_MARGIN, sheetOf } from "../../../web/src/features/documents/paper";
import type { DocumentCompany, DocumentData, DocumentSection, DocumentSignature } from "../../../web/src/features/documents/types";
import { initials, inkOn, licenseLine, quantityLabel, readableOnWhite, taxLine, taxNumberLine, websiteLabel } from "../../../web/src/features/documents/words";
import { richText, type Run } from "./richText";

/** A picture as it goes in the PDF (a PNG or JPEG's bytes), with its size in pixels. */
export interface PdfPicture {
  src: { data: Buffer; format: "png" | "jpg" };
  width: number;
  height: number;
}

/** A picture where the template finds it (render.ts puts its bytes there), with its size in pixels. */
export interface Pic {
  path: string;
  width: number;
  height: number;
}

/** Each picture the document uses (its URL as the document has it): where the template finds it; null for one that didn't load. */
export type Pics = ReadonlyMap<string, Pic | null>;

/** Each picture a document draws, by the URL it has in the document: what to load before drawing it. */
export function documentPictures(template: TemplateSettings, company: DocumentCompany, data: DocumentData): string[] {
  const own = ownLetterhead(template);
  const urls = [
    own.header && letterheadSrc(own.header.path),
    own.footer && letterheadSrc(own.footer.path),
    !own.header && company.logo,
    ...(data.options ?? []).map((o) => o.picture?.src),
    data.signatures?.customer?.image,
    data.signatures?.company?.image,
    ...(data.contract?.sections ?? []).map((s) => s.initialed?.image),
  ];
  return [...new Set(urls.filter((u): u is string => typeof u === "string" && u.length > 0))];
}

export interface DocumentInput {
  template: TemplateSettings;
  company: DocumentCompany;
  data: DocumentData;
  pictures: Pics;
  /** The business's currency ("USD"): money shows with its symbol, the numbers as in the US. */
  currency: string;
  /** Where the person printing is ("America/New_York"): the day beside a signature is theirs, as on the page. */
  timeZone?: string;
  /** Where the business is (companies.country): its dates are written that way, "22 October 2026" in the UK; the US's way without one. */
  country?: string | null;
}

/** Paragraphs of plain text: split at blank lines, line breaks in each kept. */
const paragraphs = (text: string | null | undefined) =>
  (text ?? "")
    .trim()
    .split(/\n[ \t]*\n\s*/)
    .map((p) => p.trim())
    .filter(Boolean);

/**
 * "2026-10-22" or a timestamp as "October 22, 2026", as the pages write a document's dates
 * (documents/words.ts longDate, with the same options), the way the business's country writes them:
 * "22 October 2026" in the UK.
 */
function longDate(value: string | null | undefined, tag: string): string {
  if (!value) return "";
  const d = new Date(value.length === 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(tag, { month: "long", day: "numeric", year: "numeric" });
}

/**
 * "Oct 24, 2026" for the date beside a signature (documents/words.ts shortDate): a moment's day in
 * the time zone of whoever is printing, a day ("2026-10-24") that day anywhere; "24 Oct 2026" in the UK.
 */
function shortDate(value: string | null | undefined, tag: string, timeZone?: string): string {
  if (!value) return "";
  const day = value.length === 10;
  const d = new Date(day ? `${value}T12:00:00` : value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(tag, { month: "short", day: "numeric", year: "numeric", ...(!day && timeZone && { timeZone }) });
}

/** The business's currency with the symbol people there write ("$" for Canadian dollars, "R" for rand), or US dollars when it isn't one. */
function moneyIn(currency: string): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD", currencyDisplay: "narrowSymbol" });
  } catch {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  }
}

/** The running header's and the footer's line spacing, 1.2 of their 10.5 px. */
const PLAIN_LINE = 1.2;

/** Where things sit on the sheet, in CSS px: the content box's margin and width, the room before the words, and the room the running header and footer take. */
function geometryOf(template: TemplateSettings, fullSheet: boolean, words: string, pageWidth: number) {
  const box = fullSheet ? 0 : PAGE_MARGIN;
  const boxWidth = pageWidth - 2 * box;
  const pad = fullSheet ? PAGE_MARGIN + BODY_INSET : BODY_INSET;
  const own = ownLetterhead(template);
  const line = 10.5 * PLAIN_LINE;
  const running = (fullSheet ? PAGE_MARGIN : 0) + line + 8 + 1;
  let footer = 0;
  if (own.footer) footer = (template.page_numbers ? line + 4 : 0) + (boxWidth * own.footer.height) / own.footer.width;
  else if (words || template.page_numbers) {
    // The footer's words wrap beside "Page 2 of 3" at about 5.4 px a letter (10.5 px Figtree).
    const room = boxWidth - 2 * pad - (template.page_numbers ? 96 : 0);
    const lines = Math.max(1, Math.ceil((words.length * 5.4) / room));
    footer = 2 + 10 + line * lines + (fullSheet ? PAGE_MARGIN : 0);
  }
  return { fullSheet, box, boxWidth, pad, running, footer, margin: PAGE_MARGIN };
}

/** As in EstimateDocument: above a section's title and between its paragraphs. */
const CLAUSE_GAP = 8;

/** A package's look when it has no picture: its material's color. */
const OPTION_COLOR: Record<string, string> = { shingle: "#5b6770", designer: "#6e5a4b", metal: "#3f5566", other: "#66747a" };

const DRAWN = /^data:image\/png;base64,/;

/** The fonts for each look, each tried in turn for a letter: Figtree, then Noto Sans for Vietnamese (ễ, ơ, đ). */
const MODERN = ["Figtree", "Noto Sans"];
const CLASSIC = ["Libertinus Serif", ...MODERN];

/** The document as document.typ draws it. */
export function documentView({ template, company, data, pictures, currency, timeZone, country }: DocumentInput) {
  const estimate = data.kind === "estimate";
  const kind = estimate ? "Estimate" : "Invoice";
  const color = documentColor(template, company.settings);
  const tag = dateTag(country);
  const format = moneyIn(currency);
  const money = (n: number | null | undefined) => format.format(n ?? 0);
  const pic = (url: string | null | undefined) => (url ? pictures.get(url) ?? null : null);
  const own = ownLetterhead(template);
  const words = template.footer.trim();
  // The business's paper: letter, or A4 outside the US and Canada (core paperSize).
  const sheet = sheetOf(company.paper);
  const g = geometryOf(template, printsFullSheet(own), words, sheet.width);
  // The body starts under the running header on every page; the first page's letterhead is pulled up into that room.
  const top = g.box + g.running + BODY_PAD_TOP;
  const bottom = g.box + g.footer + BODY_PAD_BOTTOM;
  const sections = data.contract?.sections ?? [];
  const section = (s: DocumentSection) => sectionView(s, pictures, tag, timeZone);

  return {
    title: data.number ? `${kind} ${data.number}` : kind,
    author: company.name,
    page: { width: sheet.width, height: sheet.height, top, bottom, x: g.box + g.pad, bodyTop: BODY_PAD_TOP },
    g,
    font: template.font === "classic" ? CLASSIC : MODERN,
    color,
    onColor: inkOn(color),
    textColor: readableOnWhite(color),
    running: `${company.name} · ${kind}${data.number != null ? ` No. ${data.number}` : ""}`,
    footer: own.footer ? { own: { picture: pic(letterheadSrc(own.footer.path)), height: cutHeight(own.footer, g.boxWidth) }, words: "", numbers: template.page_numbers } : { own: null, words, numbers: template.page_numbers },
    letterhead: own.header ? { own: { picture: pic(letterheadSrc(own.header.path)), height: cutHeight(own.header, g.boxWidth) } } : { own: null, ...letterhead(template, company, pic(company.logo)) },
    parties: {
      eyebrow: estimate ? "Prepared for" : "Bill to",
      client: data.client.name,
      lines: data.client.lines,
      heading: kind,
      meta: [data.number != null && `No. ${data.number}`, data.date && longDate(data.date, tag), estimate && data.validUntil && `Good until ${longDate(data.validUntil, tag)}`, !estimate && data.dueOn && `Due ${longDate(data.dueOn, tag)}`].filter((m): m is string => Boolean(m)),
    },
    strip: data.title || (data.facts?.length ?? 0) > 0 ? { title: data.title ?? "", facts: data.facts ?? [] } : null,
    options: (estimate && (data.options?.length ?? 0) >= 2 ? data.options! : []).map((o) => ({
      name: o.name,
      tier: o.tier,
      picture: o.picture ? pic(o.picture.src) : null,
      swatch: OPTION_COLOR[o.style] ?? OPTION_COLOR.other,
      highlights: o.highlights,
      warranty: o.warranty.trim(),
      total: o.total != null ? money(o.total) : null,
      chosen: o.chosen,
    })),
    lines: data.lines.map((line) => ({ name: line.name, description: line.description ?? "", quantity: quantityLabel(line.quantity, line.unit), price: money(line.unit_price), was: line.list_price != null ? money(line.list_price) : "", amount: money(line.total) })),
    totals: totals(data, company, money),
    notes: paragraphs(data.notes),
    terms: paragraphs(template.terms),
    sections: sections.filter((s) => !estimate || s.place !== "terms").map(section),
    signatures: estimate && signsAnything(template, data.signatures) ? signatures(template, company, data.signatures, sections.some((s) => s.place === "terms"), pictures, tag, timeZone) : null,
    termSections: estimate ? sections.filter((s) => s.place === "terms").map(section) : [],
  };
}

/** A letterhead picture's height across `width`, at the size it was cut for. */
const cutHeight = (cut: LetterheadPicture, width: number) => (width * cut.height) / cut.width;

/** Subtotal down to the total, and on an invoice its payments and what's left. */
function totals(data: DocumentData, company: DocumentCompany, money: (n: number | null | undefined) => string) {
  const estimate = data.kind === "estimate";
  const rows: Array<{ label: string; value: string; grand?: boolean }> = [{ label: "Subtotal", value: money(data.subtotal) }];
  if (data.discount > 0) rows.push({ label: data.discountLabel || "Discount", value: `−${money(data.discount)}` });
  for (const c of data.credits ?? []) rows.push({ label: c.label, value: `−${money(c.amount)}` });
  if (data.tax > 0) rows.push({ label: taxLine(company, data), value: money(data.tax) });
  if (data.taxExempt !== undefined) rows.push({ label: data.taxExempt ? `Tax exempt · ${data.taxExempt}` : "Tax exempt", value: money(0) });
  rows.push({ label: estimate && data.repeats ? "Total per visit" : "Total", value: money(data.total), grand: true });
  if (estimate && data.repeats) rows.push({ label: "How often", value: data.repeats });
  if (estimate && Number(data.deposit) > 0) rows.push({ label: "Deposit to get on the schedule", value: money(data.deposit) });
  if (!estimate) for (const p of data.payments ?? []) rows.push({ label: p.label, value: p.amount >= 0 ? `−${money(p.amount)}` : `+${money(-p.amount)}` });
  if (!estimate && data.balanceDue != null) rows.push({ label: "Balance due", value: money(data.balanceDue), grand: true });
  return rows;
}

/** The business's name, logo and details, in the template's header style (classic, centered or banner). */
function letterhead(template: TemplateSettings, company: DocumentCompany, logo: Pic | null) {
  return {
    style: template.header === "centered" || template.header === "banner" ? template.header : "classic",
    name: company.name,
    initials: initials(company.name),
    logo,
    tagline: template.tagline.trim(),
    license: template.show_license && template.license.trim() ? licenseLine(template.license) : "",
    insurer: template.show_insurer && template.insurer.trim() ? `Insured by ${template.insurer.trim()}` : "",
    taxId: taxNumberLine(company) ?? "",
    // The classic and banner headers' details, a line each; the centered one's, on one line.
    lines: [...company.address, [company.phone, company.email].filter(Boolean).join(" · "), websiteLabel(company.website)].filter(Boolean),
    line: [company.address.join(", "), company.phone, company.email, websiteLabel(company.website)].filter(Boolean).join(" · "),
  };
}

type Block =
  | { kind: "p" | "h" | "quote"; top: number; runs: Run[] }
  | { kind: "li"; top: number; marker: string; runs: Run[] }
  | { kind: "hr"; top: number }
  | { kind: "table"; top: number; columns: number; rows: Array<{ cells: Array<{ head: boolean; span: number; runs: Run[] }>; columns: number }> };

/** A contract section: its title, its paragraphs, lists, quotes and tables, and the box for the customer's initials. */
function sectionView(section: DocumentSection, pictures: Pics, tag: string, timeZone?: string) {
  // Read from its HTML in the browser that sent it (a server has no HTML parser): else its words alone.
  const blocks = section.blocks ?? contractBlocks(section.html);
  const title = section.title.trim();
  const out: Block[] = [];
  for (let n = 0; n < blocks.length; n++) {
    const b = blocks[n]!;
    const prev = blocks[n - 1];
    // The section's own space is above it; a little under the title, else a paragraph's.
    const gap = n === 0 ? (title ? 6 : 0) : CLAUSE_GAP;
    if (b.kind === "row") {
      const rows: Extract<Block, { kind: "table" }>["rows"] = [];
      for (; n < blocks.length; n++) {
        const row = blocks[n]!;
        if (row.kind !== "row" || row.table !== b.table) break;
        rows.push({ columns: row.columns, cells: row.cells.map((cell) => ({ head: cell.tag === "th", span: cell.colSpan, runs: richText(cell.html) })) });
      }
      n--;
      // Each cell spans no further than the table is wide.
      const columns = Math.max(...rows.map((r) => r.columns));
      for (const row of rows) {
        let left = columns;
        for (const cell of row.cells) left -= cell.span = Math.max(1, Math.min(cell.span, left));
        row.cells = row.cells.filter((_, i) => i < columns);
      }
      out.push({ kind: "table", top: gap, columns, rows });
    } else if (b.kind === "hr") out.push({ kind: "hr", top: 10 });
    else if (b.kind === "h3" || b.kind === "h4") out.push({ kind: "h", top: n === 0 ? gap : 12, runs: richText(b.html) });
    else if (b.kind === "li") out.push({ kind: "li", top: prev?.kind === "li" && b.number > 1 ? 3 : gap, marker: b.list === "ol" ? `${b.number}.` : "•", runs: richText(b.html) });
    else if (b.kind === "quote") out.push({ kind: "quote", top: prev?.kind === "quote" && prev.quote === b.quote ? 0 : gap, runs: richText(b.html) });
    else out.push({ kind: "p", top: gap, runs: richText(b.html, b.kind === "text") });
  }
  const done = section.initialed && DRAWN.test(section.initialed.image) ? section.initialed : null;
  return {
    title,
    blocks: out,
    initials: section.initials ? { date: done?.date ? shortDate(done.date, tag, timeZone) : "", picture: done ? pictures.get(done.image) ?? null : null } : null,
  };
}

/** Whether there's any signature line to draw. */
const signsAnything = (template: TemplateSettings, signatures: DocumentData["signatures"]) =>
  template.customer_signs || template.company_signs || Boolean(signatures?.customer?.image) || Boolean(signatures?.company?.image);

/** The signature lines the template asks for, and any line someone already signed. */
function signatures(template: TemplateSettings, company: DocumentCompany, signed: DocumentData["signatures"], terms: boolean, pictures: Pics, tag: string, timeZone?: string) {
  const line = (label: string, signature: DocumentSignature | null) => {
    const picture = signature?.image ? pictures.get(signature.image) ?? null : null;
    return { label, picture, name: signature?.name ?? "", date: template.sign_dates && picture && signature?.date ? shortDate(signature.date, tag, timeZone) : "" };
  };
  const customer = signed?.customer ?? null;
  const business = signed?.company ?? null;
  return {
    intro: terms ? "By signing, you agree to this estimate and the terms on the pages that follow." : "",
    dates: template.sign_dates,
    lines: [
      ...(template.customer_signs || customer?.image ? [line(template.customer_label.trim() || "Customer", customer)] : []),
      ...(template.company_signs || business?.image ? [line(companySignatureLabel(template, company.name), business)] : []),
    ],
  };
}

export type DocumentView = ReturnType<typeof documentView>;

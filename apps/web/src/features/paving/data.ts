/**
 * The paving flow's records: a paving project is a quote with a takeoff (a measurement whose shapes
 * are paving items). Where a project stands comes from them and the job and invoices that follow:
 * takeoff, estimate, proposal, schedule, invoice, like a paving app's job record. Roofing projects
 * (features/roofing) are the same records with a roof for the takeoff, so they share these.
 */
import { marginPct } from "@crewtavo/core/estimates";
import { evaluateFormula, formulaVariables, usesDepth, type FormulaVariable } from "@crewtavo/core/formulas";
import { drawingPitchFactor, edgeLengths, type Section } from "@crewtavo/core/geo";
import { lawnQuantities } from "@crewtavo/core/lawn";
import { countsOn, lineTotal, optionTotals, toCents, type Amount, type OptionLine, type TotalsPromo } from "@crewtavo/core/money";
import { isPavingTakeoff, pavingQuantities } from "@crewtavo/core/paving";
import { getPreset } from "@crewtavo/core/presets";
import { ROOFING_VARIABLE_NAMES, savedRoofingQuantities } from "@crewtavo/core/roofing";
import type { IconName } from "@/components/ui/Icon";
import { statusText } from "@/components/ui/StatusPill";

/** One step of a trade's project, as its progress pills and the trade's list page show it. */
export interface FlowStep<Id extends string = string> {
  id: Id;
  label: string;
  icon: IconName;
  text: string;
}

export const STEPS: Array<FlowStep<StepId>> = [
  { id: "takeoff", label: "Takeoff", icon: "area", text: "Measure the lot on the aerial" },
  { id: "estimate", label: "Estimate", icon: "dollar", text: "Price it from your price book" },
  { id: "proposal", label: "Proposal", icon: "send", text: "Send it to sign online" },
  { id: "schedule", label: "Schedule", icon: "calendar", text: "Turn it into a job for a crew" },
  { id: "invoice", label: "Invoice", icon: "invoice", text: "Bill the deposit and the rest" },
];
export type StepId = "takeoff" | "estimate" | "proposal" | "schedule" | "invoice";

/** Whether every invoice is settled: paid, voided or written off. */
export const invoicesSettled = (invoices: ReadonlyArray<{ status: string }>) => invoices.length > 0 && invoices.every((i) => ["paid", "void", "written_off"].includes(i.status));

export interface TakeoffRow {
  id: string;
  title: string;
  sections: unknown;
  total_area_sqft: number;
  total_area_sqyd: number;
  total_length_ft: number;
  roof_pitch: string | null;
  waste_pct: number;
  roofing_squares: number | null;
  snapshot_path: string | null;
  show_on_quote: boolean;
  updated_at: string;
  /** The aerial imagery it was drawn on, or "report" for a roof typed in from a report (core isReportRoof). */
  provider?: string | null;
}
export const TAKEOFF_FIELDS = "id, title, sections, total_area_sqft, total_area_sqyd, total_length_ft, roof_pitch, waste_pct, roofing_squares, snapshot_path, show_on_quote, updated_at, provider";

export const sectionsOf = (m: Pick<TakeoffRow, "sections"> | null | undefined): Section[] => (Array.isArray(m?.sections) ? (m!.sections as Section[]) : []);
export const isPaving = (m: Pick<TakeoffRow, "sections"> | null | undefined) => isPavingTakeoff(sectionsOf(m));

/** Every value a quote formula can use, for a saved takeoff: the same ones the server fills in. */
export function takeoffVariables(m: TakeoffRow, depthIn: number | null): Record<FormulaVariable, number | null> {
  const sections = sectionsOf(m);
  const edges = edgeLengths({ sections });
  let pitch: number | null = null;
  try {
    pitch = drawingPitchFactor({ sections }, m.roof_pitch);
  } catch {
    pitch = null;
  }
  return {
    area_sqft: Number(m.total_area_sqft),
    area_sqyd: Number(m.total_area_sqyd),
    length_ft: Number(m.total_length_ft),
    count: sections.filter((s) => s.kind === "Count").length,
    depth_in: depthIn ?? sections.find((s) => s.depth_in)?.depth_in ?? null,
    pitch_factor: pitch,
    waste: Number(m.waste_pct) / 100,
    waste_pct: Number(m.waste_pct),
    eave_ft: edges.eave,
    rake_ft: edges.rake,
    ridge_ft: edges.ridge,
    hip_ft: edges.hip,
    valley_ft: edges.valley,
    ...lawnQuantities(sections),
    ...pavingQuantities(sections),
    ...savedRoofingQuantities(sections, m.roof_pitch, Number(m.waste_pct)),
  };
}

/** A formula's value for a takeoff, or null when it can't be worked out (a value it needs is missing). */
export function formulaValue(formula: string, vars: Record<string, number | null>): number | null {
  try {
    return Math.round(evaluateFormula(formula, vars) * 1000) / 1000;
  } catch {
    return null;
  }
}

/**
/** Where Roofing's standard setup files its measured services: Roof, Tear-off, Gutters and the rest. */
const ROOFING_CATEGORIES = new Set(getPreset("roofing_exteriors").services.filter((s) => s.formula_name).map((s) => s.category));

/**
 * What a service prices, by the values its formula reads (or, for a price list from before paving
 * items, its name): the asphalt itself, sealing it, a roof, or the rest. A roof's service belongs to
 * another trade on the same price list, and a lot's estimate never offers it: a takeoff's area would
 * price shingles as if the lot were a roof, and its lines would price gutters by the foot. It's told
 * by a roof value in its formula, or by sitting in one of Roofing's own categories (gutters and
 * siding read plain lengths and areas, which say nothing about the trade).
 */
export function serviceKind(formula: string | null, name = "", category: string | null = null): "pave" | "seal" | "roof" | "other" {
  if (!formula) return "other";
  let names: Set<string>;
  try {
    names = formulaVariables(formula);
  } catch {
    return "other";
  }
  if (ROOFING_VARIABLE_NAMES.some((roof) => names.has(roof)) || (category && ROOFING_CATEGORIES.has(category))) return "roof";
  if (names.has("sealcoat_sqft") || (/seal ?coat/i.test(name) && (names.has("area_sqft") || names.has("asphalt_sqft")))) return "seal";
  if (names.has("asphalt_sqft") || names.has("asphalt_sqyd") || names.has("area_sqyd") || names.has("area_sqft")) return "pave";
  return "other";
}
/**
 * Whether a service prices the asphalt itself: paving it, its stone base, milling and overlaying it.
 * On a takeoff's estimate the paving calculator prices those, so they aren't offered beside it and
 * the same asphalt is never priced in two places; the rest of the price list (sealcoat, striping,
 * crack seal, patching, concrete) are the extras.
 */
export function pavesAsphalt(formula: string | null, name = ""): boolean {
  if (serviceKind(formula, name) === "pave") return true;
  try {
    return Boolean(formula && formulaVariables(formula).has("overlay_sqft"));
  } catch {
    return false;
  }
}
export { usesDepth };

/**
 * How a service prices a row of stalls: its painted lines by the foot, or each stall. A stall row
 * counts both ways (core pavingQuantities: its lines are in stripe_ft, its stalls in stalls), so one
 * of each on an estimate prices the same paint twice.
 */
export function stallPricing(formula: string | null): "foot" | "stall" | null {
  if (!formula) return null;
  try {
    const names = formulaVariables(formula);
    return names.has("stalls") ? "stall" : names.has("stripe_ft") || names.has("stripe_white_ft") ? "foot" : null;
  } catch {
    return null;
  }
}

/** Where Paving's standard setup files its services: Paving, Striping and the rest. */
const PAVING_CATEGORIES = new Set(getPreset("paving").services.map((s) => s.category));
/**
 * Whether a service with no formula goes on a lot's estimate once, as it is: mobilization, a permit.
 * One priced by the foot or the ton needs an amount nobody measured, so that's added on the quote.
 */
export const pricedOnce = (s: { formula: string | null; unit: string; category: string | null }) =>
  !s.formula && (s.unit === "ea" || s.unit === "job") && Boolean(s.category && PAVING_CATEGORIES.has(s.category));

export interface QuoteForFlow {
  status: string;
  lines: Array<unknown>;
  jobs: Array<{ id: string; status: string }>;
}

/** Where a project is: the first step not done yet ("done" once the last invoice is paid). */
export function currentStep(q: QuoteForFlow | null, takeoff: TakeoffRow | null, invoices: Array<{ status: string }> = []): StepId | "done" {
  // Priced on the calculator without a takeoff, a project is past its first step.
  if (!takeoff && !q?.lines.length) return "takeoff";
  if (!q || !q.lines.length) return "estimate";
  // A lost or archived proposal stopped there: nothing after it is next.
  if (["draft", "sent", "changes_requested"].includes(q.status) || (["lost", "archived"].includes(q.status) && !q.jobs.length)) return "proposal";
  if (q.status === "approved" || !q.jobs.length) return "schedule";
  if (!invoicesSettled(invoices)) return "invoice";
  return "done";
}

/** A short word for the project list. A lost proposal is quiet, as a lost quote is everywhere else. */
export function stageLabel(q: StageQuote, hasTakeoff: boolean): { label: string; tone: "muted" | "info" | "warning" | "good" | "danger" } {
  if (q.status === "lost") return { label: statusText("quote", q.status), tone: "muted" };
  if (q.status === "archived") return { label: statusText("quote", q.status), tone: "muted" };
  if (!q.lines?.length) return { label: hasTakeoff ? "Estimate" : "Takeoff", tone: "muted" };
  if (q.status === "draft") return { label: "Ready to send", tone: "info" };
  if (q.status === "sent") return { label: "Proposal sent", tone: "info" };
  if (q.status === "changes_requested") return { label: statusText("quote", q.status), tone: "warning" };
  if (q.status === "approved") return { label: "Won", tone: "good" };
  const job = q.jobs?.[0];
  const due = owed(job);
  if (due === "invoice") return { label: "To invoice", tone: "good" };
  if (due === "unsent") return { label: "Invoice not sent", tone: "good" };
  if (due === "unpaid") return { label: "Awaiting payment", tone: "info" };
  if (jobClosed(job)) return { label: "Done", tone: "good" };
  return { label: "Job", tone: "good" };
}

/** A project's job, with its invoices where the list or the page loaded them. */
export type StageJob = { status: string; invoices?: ReadonlyArray<{ status: string }> | null };
/** What a project's stage and group are read from. */
export type StageQuote = { status: string; lines?: unknown[]; jobs?: StageJob[] };

/** A job that's finished or put away. Its project is done once nothing on it is still owed. */
export const jobClosed = (job: { status: string } | null | undefined) => job?.status === "completed" || job?.status === "archived";

/**
 * What a finished job still has to bill or collect: an invoice to make, one made and never sent, or
 * one sent and not paid. Null once every invoice is settled, and for a job put away. Someone who
 * can't see invoices gets none back, so their finished jobs read "Done" as they always did.
 */
export function owed(job: StageJob | null | undefined): "invoice" | "unsent" | "unpaid" | null {
  if (job?.status === "requires_invoicing") return "invoice";
  if (job?.status !== "completed" || !job.invoices?.length) return null;
  if (job.invoices.some((i) => i.status === "draft")) return "unsent";
  return invoicesSettled(job.invoices) ? null : "unpaid";
}

/** The project list's groups, in the order they're shown: what someone must act on first. */
export const PROJECT_GROUPS = [
  { key: "changes", label: "Changes requested", tone: "warning", icon: "alert" },
  { key: "won", label: "Signed: ready to schedule", tone: "good", icon: "check" },
  { key: "invoice", label: "To invoice", tone: "good", icon: "invoice" },
  { key: "ready", label: "Ready to send" },
  { key: "sent", label: "Proposal sent" },
  { key: "unpaid", label: "Awaiting payment" },
  { key: "working", label: "Takeoff and estimate" },
  { key: "job", label: "In progress" },
  { key: "done", label: "Done" },
  { key: "closed", label: "Lost or archived" },
] as const satisfies ReadonlyArray<{ key: string; label: string; tone?: "warning" | "danger" | "good"; icon?: IconName }>;
export type ProjectGroupKey = (typeof PROJECT_GROUPS)[number]["key"];

/** Which group a project is in: the same reading as stageLabel, so a row's group and its words agree. */
export function projectGroup(q: StageQuote): ProjectGroupKey {
  if (q.status === "lost" || q.status === "archived") return "closed";
  if (!q.lines?.length) return "working";
  if (q.status === "changes_requested") return "changes";
  if (q.status === "draft") return "ready";
  if (q.status === "sent") return "sent";
  if (q.status === "approved") return "won";
  const job = q.jobs?.[0];
  const due = owed(job);
  // An invoice made and never sent is still one to send, so it sits with the jobs to invoice.
  if (due) return due === "unpaid" ? "unpaid" : "invoice";
  return jobClosed(job) ? "done" : "job";
}

/** Whether a project still needs someone: not lost or put away, and not finished and paid. */
export const isOpenProject = (q: StageQuote) => !["done", "closed"].includes(projectGroup(q));

/** Projects in their groups (PROJECT_GROUPS' order, each in the list's order), without the empty ones. */
export function groupProjects<R extends { quote: StageQuote }>(rows: readonly R[]) {
  return PROJECT_GROUPS.map((g) => ({ ...g, rows: rows.filter((r) => projectGroup(r.quote) === g.key) })).filter((g) => g.rows.length > 0);
}

// ---------------------------------------------------------------------------------------------
// The estimate's money
// ---------------------------------------------------------------------------------------------

/**
 * The lines the option looked at (`optionId`) is made of: its own and the ones on every option, and
 * every line without options. What's ticked, taken off and listed on the estimate step.
 */
export const viewedLines = <L extends { option_id: string | null }>(lines: readonly L[], optionId: string | null): L[] =>
  lines.filter((l) => l.option_id === null || l.option_id === optionId);

/** A quote line as the estimate's money reads it. */
export interface SumsLine extends OptionLine {
  unit_cost: Amount;
  material_cost: Amount;
  /** Materials priced at the supplier: one the branch hasn't priced has no total. */
  materials: { items: ReadonlyArray<{ total: number | null; quantity: number }> } | null;
}

/** The quote as the estimate's money reads it; its saved totals are the option shown's. */
export interface SumsQuote {
  option_id: string | null;
  subtotal: Amount;
  total: Amount;
  tax_rate: Amount;
  discount_amount: Amount;
  promo: TotalsPromo | null;
  lines: readonly SumsLine[];
}

export interface EstimateSums {
  cost: number;
  /** Every line that counts has a cost, so the profit and margin are real. */
  costKnown: boolean;
  /** Before tax and any discount. */
  price: number;
  profit: number;
  margin: number | null;
  /** With tax, after any discount. */
  total: number;
  /** What the supplier priced the materials at, for the lines that count; null when none were. */
  materials: number | null;
  /** Something the branch hasn't priced: the materials cost at least this much. */
  materialsPartial: boolean;
}

/**
 * The estimate's cost, price, profit and margin for the option looked at (`optionId`; null for an
 * estimate without options): the lines that count on it (core countsOn: its own and the shared ones,
 * not add-ons left off), priced as the quote's saved totals for the option shown and, for another,
 * as the database will work them out once it's shown (core optionTotals).
 */
export function estimateSums(quote: SumsQuote, optionId: string | null): EstimateSums {
  const counted = quote.lines.filter((l) => countsOn(l, optionId));
  const cost = counted.reduce((t, l) => t + (l.unit_cost == null ? 0 : toCents(lineTotal(l.quantity, l.unit_cost))), 0);
  const costKnown = counted.every((l) => l.unit_cost != null);
  const totals =
    optionId !== null && optionId !== quote.option_id
      ? optionTotals(quote.lines, optionId, quote.option_id, { taxRate: quote.tax_rate, discountAmount: quote.discount_amount, promo: quote.promo })
      : { subtotal: Number(quote.subtotal), total: Number(quote.total) };
  const price = toCents(totals.subtotal);
  const priced = counted.filter((l) => l.material_cost != null);
  return {
    cost: cost / 100,
    costKnown,
    price: price / 100,
    profit: (price - cost) / 100,
    margin: costKnown ? marginPct(price / 100, cost / 100) : null,
    total: Number(totals.total),
    materials: priced.length ? priced.reduce((t, l) => t + toCents(l.material_cost), 0) / 100 : null,
    materialsPartial: priced.some((l) => l.materials?.items.some((i) => i.total === null && i.quantity > 0)),
  };
}

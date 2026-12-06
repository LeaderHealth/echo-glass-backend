/**
 * The request -> quote -> job -> invoice workflow, measurements and quote formulas.
 * Plain reads and edits (lists, forms) go straight to Supabase from the browser; these routes are
 * the steps with rules, side effects or secrets.
 */
import {
  ADMINS,
  LAWN_ADD_ONS,
  evaluateFormula,
  FormulaError,
  OFFICE,
  SALES,
  seesInvoices,
  validateFormula,
} from "@crewtavo/core";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { requireCompany, requireUser } from "../lib/auth";
import { appUrl, dbError, HttpError, isoDate, must, param, readJson, requireEnv, uuid } from "../lib/http";
import { clientLink } from "../lib/links";
import { noAssistants } from "../lib/noAssistants";
import { roofSegments } from "../services/external";
import { applyMeasurement, saveMeasurement } from "../services/measurements";
import { addMissingServices, fillMissingFormulas } from "../services/presetServices";
import { draftQuote, setQuoteAi } from "../services/quoteDrafts";
import { SITE_PRICE_SET, sitePriceSet } from "../services/roofPackages";
import { BATCH_JOBS, convertQuote, invoiceJobs, quoteFromRequest, remindInvoices, sendChoicesOf, sendInvoice, sendQuote, sendSchema, TEMPLATE_NOT_SENT, TOO_MANY_JOBS, type SalesScope } from "../services/sales";

export const sales = new Hono<AppEnv>();

/** The person's client, their company, and the address client links use (services/sales.ts). */
const scope = (c: Context<AppEnv>): SalesScope => ({ db: c.var.db, env: c.env, companyId: c.var.companyId, baseUrl: appUrl(c), noMoney: !seesInvoices(c.var.role, c.var.permissions) });

/** A send's scope, with the person's own email on file when they ticked "Send me a copy". */
async function sendScope(c: Context<AppEnv>, copy: boolean | undefined): Promise<SalesScope> {
  if (!copy) return scope(c);
  const { data } = await c.var.db.from("profiles").select("email").eq("user_id", c.var.userId).maybeSingle();
  return { ...scope(c), copyTo: data?.email ?? "" };
}

// ---------------------------------------------------------------------------------------------
// Requests and quotes
// ---------------------------------------------------------------------------------------------

/** Start a draft quote from a request, carrying over the client, property and any measurement. */
sales.post("/requests/:id/quote", requireUser, requireCompany(SALES, "sales"), async (c) => {
  return c.json(await quoteFromRequest(scope(c), param(c, "id")), 201);
});

/**
 * Draft a quote: the same draft, filled in from the request (services/quoteDrafts.ts), with Claude
 * when the company has it on for this, else from the price list. Nothing is sent.
 */
sales.post("/requests/:id/draft-quote", requireUser, requireCompany(SALES, "sales"), async (c) => {
  return c.json(await draftQuote(scope(c), param(c, "id"), c.var.userId), 201);
});

/** Draft quotes with Claude, on (once Claude answers with the company's key) or off: Settings → Company. */
sales.put("/quotes/drafting", requireUser, requireCompany(ADMINS), async (c) => {
  const body = await readJson(c, z.object({ ai: z.boolean() }));
  return c.json(await setQuoteAi(c.env, c.var.companyId, c.var.userId, body.ai));
});

/**
 * Fill quote line quantities (or prices) from a measurement using each line's formula.
 * Variables: FORMULA_VARIABLES (area_sqft, length_ft, pitch_factor, the roof edges and so on).
 * `line_ids` fills only those lines (one just added or changed on a roof estimate); without it,
 * every line with a formula follows the measurement ("Update from the roof"). A line whose formula
 * reads a depth gets its own: `depths` by line id (what the office confirmed), else with
 * `item_depths` its item's default before `depth_in`. `depth_in` alone is one depth for every line,
 * as it always was.
 */
sales.post("/quotes/:id/apply-measurement", requireUser, requireCompany(SALES, "sales"), async (c) => {
  const id = param(c, "id");
  const depth = z.number().positive().max(48);
  const body = await readJson(c, z.object({ measurement_id: uuid, depth_in: depth.optional(), depths: z.record(uuid, depth).optional(), item_depths: z.boolean().optional(), line_ids: z.array(uuid).min(1).max(500).optional() }));
  return c.json(await applyMeasurement(c.var.db, c.var.companyId, id, body.measurement_id, body.depth_in, body.line_ids, { depths: body.depths, itemDepths: body.item_depths }));
});

/**
 * Turn a quote into a job. One the client never signed keeps the contract it was sent with first,
 * approved in the name of the person converting it (services/sales.ts convertQuote).
 */
sales.post("/quotes/:id/convert", requireUser, requireCompany(SALES, "sales"), async (c) => {
  const id = param(c, "id");
  const { data: profile } = await c.var.db.from("profiles").select("full_name").eq("user_id", c.var.userId).maybeSingle();
  return c.json({ job_id: await convertQuote(scope(c), id, profile?.full_name?.trim() || "Office") }, 201);
});

sales.post("/quotes/:id/send", requireUser, requireCompany(SALES, "sales"), async (c) => {
  const body = await readJson(c, sendSchema);
  return c.json(await sendQuote(await sendScope(c, body.copy), param(c, "id"), body));
});

/**
 * The client's link for a quote or invoice, without sending it or changing its status (preview, PDF).
 * It opens without a sign-in, so never for an AI assistant (lib/noAssistants.ts).
 */
sales.get("/:kind{quotes|invoices}/:id/link", requireUser, noAssistants, requireCompany(SALES), async (c) => {
  const kind = c.req.param("kind") === "quotes" ? "quote" : "invoice";
  const id = param(c, "id");
  const table = kind === "quote" ? "quotes" : "invoices";
  const record = must(await c.var.db.from(table).select("id, client_id").eq("id", id).eq("company_id", c.var.companyId).maybeSingle(), `${kind === "quote" ? "Quote" : "Invoice"} not found.`);
  if (!record.client_id) throw new HttpError(400, TEMPLATE_NOT_SENT);
  // A one-day preview link that also works while the document is still a draft.
  return c.json({ link: await clientLink(c.env, appUrl(c), { c: c.var.companyId, t: kind, id, pv: 1 }, 1) });
});

/** Who the Send dialog offers for a quote or invoice: the client and their contacts, by email and by text. */
sales.get("/:kind{quotes|invoices}/:id/recipients", requireUser, requireCompany(SALES), async (c) => {
  return c.json(await sendChoicesOf(scope(c), c.req.param("kind") === "quotes" ? "quote" : "invoice", param(c, "id")));
});

// ---------------------------------------------------------------------------------------------
// Jobs and invoices
// ---------------------------------------------------------------------------------------------

// month (its first day): a monthly job's invoice for that month, once.
sales.post("/jobs/:id/invoice", requireUser, requireCompany(OFFICE, "invoices"), async (c) => {
  const body = await readJson(c, z.object({ kind: z.enum(["standard", "deposit", "progress", "visits", "retainage"]).default("standard"), amount: z.number().positive().max(100_000_000).optional(), month: isoDate.optional() }));
  // A one-off job's final invoice bills everything that's left, so a deposit or progress invoice
  // after it would bill the same work twice (the database only counts those against each other).
  if (body.kind === "deposit" || body.kind === "progress") {
    const jobId = param(c, "id");
    const [job, final] = await Promise.all([
      c.var.db.from("jobs").select("kind").eq("id", jobId).maybeSingle(),
      c.var.db.from("invoices").select("number").eq("job_id", jobId).eq("kind", "standard").neq("status", "void").order("number").limit(1),
    ]);
    if (job.error) throw dbError(job.error);
    if (final.error) throw dbError(final.error);
    if (job.data && job.data.kind !== "recurring" && final.data?.length) {
      throw new HttpError(400, `This job already has its final invoice (#${final.data[0]!.number}), which bills everything that was left. Void it first to bill ${body.kind === "deposit" ? "a deposit" : "part of the job"}.`);
    }
  }
  const { data, error } = await c.var.db.rpc("create_invoice_for_job", { p_job: param(c, "id"), p_kind: body.kind, ...(body.amount ? { p_amount: body.amount } : {}), ...(body.month ? { p_month: body.month } : {}) });
  if (error) throw dbError(error);
  return c.json({ invoice_id: data }, 201);
});

// Batch invoicing: one invoice per finished job (completed visits for per-visit jobs, and each month
// a monthly job is due), optionally with each job's logged hours (at rate_id) and materials, and
// optionally email each one. Each job succeeds or fails on its own. 50 jobs a call: the Invoices
// page sends more a group at a time (apps/web/src/features/invoices/batch.ts).
sales.post("/invoices/batch", requireUser, requireCompany(OFFICE, "invoices"), async (c) => {
  const body = await readJson(c, z.object({ job_ids: z.array(uuid).min(1).max(BATCH_JOBS, TOO_MANY_JOBS), send: z.boolean().default(false), logged_work: z.boolean().default(false), rate_id: uuid.optional() }));
  return c.json(await invoiceJobs(scope(c), body.job_ids, body.send, body.logged_work ? { rateId: body.rate_id } : undefined));
});

// Friendly reminders for unpaid invoices, by email.
sales.post("/invoices/remind", requireUser, requireCompany(OFFICE, "invoices"), async (c) => {
  const body = await readJson(c, z.object({ invoice_ids: z.array(uuid).min(1).max(100) }));
  return c.json(await remindInvoices(scope(c), body.invoice_ids));
});

// Promo codes: the database checks the code's rules and recalculates the totals. Not on a quote
// whose price was set on site (roofPackages.ts sitePriceSet): the code would come off the price
// agreed, or replace it.
const promoBody = z.object({ code: z.string().trim().min(1, "Enter a promo code.").max(40) });
for (const [path, kind, roles, area] of [["quotes", "quote", SALES, "sales"], ["invoices", "invoice", OFFICE, "invoices"]] as const) {
  sales.post(`/${path}/:id/promo`, requireUser, requireCompany(roles, area), async (c) => {
    const { code } = await readJson(c, promoBody);
    const id = param(c, "id");
    if (kind === "quote") {
      const quote = must(
        await c.var.db
          .from("quotes")
          .select("priced_on_site_at, option_id, promo_code_id, discount_amount, lines:quote_line_items(option_id, name, service_id, formula, optional, selected)")
          .eq("id", id)
          .eq("company_id", c.var.companyId)
          .maybeSingle(),
        "Quote not found.",
      );
      if (sitePriceSet(quote, quote.lines)) throw new HttpError(409, SITE_PRICE_SET);
    }
    const { data, error } = await c.var.db.rpc("apply_promo_code", { p_kind: kind, p_id: id, p_code: code });
    if (error) throw dbError(error);
    return c.json(data as Record<string, unknown>);
  });
  sales.delete(`/${path}/:id/promo`, requireUser, requireCompany(roles, area), async (c) => {
    const { error } = await c.var.db.rpc("remove_promo_code", { p_kind: kind, p_id: param(c, "id") });
    if (error) throw dbError(error);
    return c.json({ ok: true });
  });
}

sales.post("/invoices/:id/send", requireUser, requireCompany(OFFICE, "invoices"), async (c) => {
  const body = await readJson(c, sendSchema);
  return c.json(await sendInvoice(await sendScope(c, body.copy), param(c, "id"), body));
});

// ---------------------------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------------------------

const featureCollection = z.object({
  type: z.literal("FeatureCollection"),
  features: z
    .array(
      z.object({
        type: z.literal("Feature"),
        id: z.union([z.string(), z.number()]).optional(),
        // The points are checked shape by shape in summarizeFeatureCollection.
        geometry: z.object({ type: z.enum(["Polygon", "MultiPolygon", "LineString", "Point", "MultiPoint"]), coordinates: z.unknown() }),
        properties: z.record(z.string(), z.unknown()).nullable().optional(),
      }),
    )
    .max(500),
});

/** Where the map was when the drawing was saved, so reopening it starts there. */
const lngLat = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const mapView = z.object({
  center: lngLat,
  zoom: z.number().min(0).max(24),
  imagery: z.string().max(40).optional(),
  // Auto, or a source someone picked; and slope or contours on top.
  mode: z.enum(["auto", "manual"]).optional(),
  overlays: z.array(z.string().max(20)).max(5).optional(),
  attribution: z.string().max(300).optional(),
  // A plan sheet lined up on the map (apps/web/src/features/measure/PlanOnMap.tsx): which file and
  // page, where its corners are, and the size of the picture those corners were worked out for.
  plan: z
    .object({
      id: uuid,
      page: z.number().int().min(1).max(10_000),
      corners: z.tuple([lngLat, lngLat, lngLat, lngLat]),
      size: z.tuple([z.number().positive().max(100_000), z.number().positive().max(100_000)]),
      opacity: z.number().min(0).max(1),
      paper: z.boolean(),
      hidden: z.boolean().optional(),
    })
    .optional(),
});

sales.post("/measurements", requireUser, requireCompany([...SALES, "crew_lead"]), async (c) => {
  const body = await readJson(
    c,
    z.object({
      id: uuid.optional(),
      title: z.string().trim().min(1).max(200).default("Measurement"),
      property_id: uuid.nullable().optional(),
      request_id: uuid.nullable().optional(),
      quote_id: uuid.nullable().optional(),
      invoice_id: uuid.nullable().optional(),
      provider: z.string().max(40).default("naip"),
      geojson: featureCollection,
      roof_pitch: z.string().max(20).nullable().optional(),
      waste_pct: z.number().min(0).max(100).default(0),
      view: mapView.optional(),
      // The picture of the drawing the browser just uploaded. Left out, the saved one stays.
      snapshot_path: z.string().max(200).optional(),
    }),
  );
  if (body.snapshot_path && !new RegExp(`^${c.var.companyId}/measurements/[0-9a-f-]{36}\\.(jpg|png)$`).test(body.snapshot_path)) {
    throw new HttpError(400, "That map picture isn't one of this company's.");
  }
  const saved = await saveMeasurement(c.var.db, c.var.companyId, body);
  return c.json({ id: saved.id, ...saved.summary, roofing_squares: saved.squares }, body.id ? 200 : 201);
});

/**
 * The lawn add-ons a price list is missing (matched by name): trees, obstacles, edging, steep ground
 * and mulch from beds. One it has without a formula gets the add-on's formula.
 */
sales.post("/lawn/services", requireUser, requireCompany(ADMINS, "settings"), async (c) => {
  const filled = await fillMissingFormulas(c.var.db, c.var.companyId, "lawn_exterior", LAWN_ADD_ONS);
  return c.json({ added: await addMissingServices(c.var.db, c.var.companyId, "lawn_exterior", LAWN_ADD_ONS), filled });
});

sales.post("/formulas/evaluate", requireUser, requireCompany(), async (c) => {
  const body = await readJson(c, z.object({ formula: z.string().max(300), variables: z.record(z.string(), z.number().nullable()) }));
  try {
    // Only values a measurement supplies, so a formula that checks out here works on quotes.
    validateFormula(body.formula);
    return c.json({ value: evaluateFormula(body.formula, body.variables) });
  } catch (error) {
    if (error instanceof FormulaError) throw new HttpError(400, error.message);
    throw error;
  }
});

/** Roof planes and suggested pitch from Google's Solar API. */
sales.post("/roof-insights", requireUser, requireCompany(SALES, "sales"), async (c) => {
  const body = await readJson(c, z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }));
  const key = requireEnv(c.env, "GOOGLE_MAPS_SERVER_KEY", "Roof insights");
  const result = await roofSegments(key, body.lat, body.lng);
  if (!result) throw new HttpError(404, "Google has no roof data for this location. Measure the pitch on site.");
  return c.json(result);
});

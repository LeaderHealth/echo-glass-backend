/**
 * One roofing project, start to finish, on one page: the roof measured on the map, the estimate
 * priced from its package (with the range the homeowner will see beside it), the range going out
 * and the homeowner's yes, the site visit on the iPad and the signed estimate, then the job and the
 * invoices. Six steps (ROOF_STEPS; five for someone who can't see invoices); the page opens wherever the project is. A roof the map can't
 * measure goes to a salesperson to measure on site (flow/MeasureOnSite.tsx), and one measured by a
 * report (EagleView, Hover) has its numbers typed in instead of being drawn (flow/RoofReport.tsx).
 *
 * A record page (Page-Quote.dc.html, Mobile-Sales Quote): the crumb, title, its stage as a dot and
 * words with the client, address and number, "Open the quote" and a More menu; the steps as a strip
 * under the title; then each step a section on a hairline (an inset card on a phone). Only the step
 * the project is at has a green button.
 *
 * The estimate is the estimate kit's (useEstimateQuote), so a tap on − or + shows at once; the rest
 * of the project (its dates, deposit and job) loads beside it (flow/data.ts). The pieces every trade
 * shares (the step strip, the step sections, the invoices) are paving/ProjectFlow's.
 */
import { isReportRoof } from "@crewtavo/core/roofing";
import { useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { DetailColumns, DetailHeader } from "@/components/ui/DetailPage";
import { Icon } from "@/components/ui/Icon";
import { BackLink } from "@/components/ui/PageHeader";
import { DetailSkeleton } from "@/components/ui/Skeleton";
import { ErrorState, NoAccess } from "@/components/ui/States";
import { StatusPill } from "@/components/ui/StatusPill";
import { addressLine, formatMoney, timeAgo } from "@/lib/format";
import { can, hasRole, useSession } from "@/lib/session";
import { readApproval } from "../documents/data";
import { usePictures } from "../measure/drawings";
import { FlowProgress, InvoiceStepBody, invoiceStatus, measureLinkFor, StepCard, stepsFor, useJobInvoices, useScrollToHash, type FlowTrade } from "../paving/ProjectFlow";
import { isRoofingCompany, ROOF_STEPS, roofStep, toSchedule, type RoofStepId } from "./data";
import { counts, firstName, useEstimateQuote } from "./estimate";
import { blankTab, useFreshEstimate, useOpenPreview, useRefreshProject, useRoofProject, useSiteVisitWhen, useTeam, useWatchProject } from "./flow/data";
import { EstimateStep } from "./flow/EstimateStep";
import { CantMeasureButton, MeasureOnSiteCard } from "./flow/MeasureOnSite";
import { RoofReportButton } from "./flow/RoofReport";
import { capital, homeownerName, isPriced, personName, rangeState, rangeStepStatus, visitStepStatus } from "./flow/model";
import { projectStage } from "./flow/projects";
import type { SendChannel, SendMode } from "./flow/RangeCard";
import { RangeStep } from "./flow/RangeStep";
import { RoofCard } from "./flow/RoofCard";
import { RoofSchedule } from "./flow/RoofSchedule";
import { SendEstimateDialog } from "./flow/SendEstimateDialog";
import { VisitStep } from "./flow/VisitStep";
import styles from "./flow/flow.module.css";

export const ROOFING: FlowTrade<RoofStepId> = {
  id: "roofing",
  name: "Roofing",
  path: "/roofing",
  steps: ROOF_STEPS,
  current: roofStep,
  notFound: "That roofing project wasn't found. It may have been deleted.",
  takeoff: {
    empty: "Nothing measured yet",
    text: "Outline the roof on the aerial (or start from the building's outline), set its pitch, and mark the eaves, rakes, ridges, hips and valleys.",
    start: "Measure the roof",
    after: "After the roof is measured",
    first: "Measure the roof first; the estimate prices from it.",
  },
  sheet: {
    name: "roof report",
    text: "The roof on the aerial with its edges, scale and measurements, so the client sees exactly what you're pricing.",
    missing: "Save the roof on the map first to make the report.",
  },
};

/** Roof estimates are for the people who price work. */
export function RoofingProjectPage() {
  const session = useSession();
  const { id = "" } = useParams();
  // Without Roofing installed there's no project page: its quote is still under Quotes.
  if (!isRoofingCompany(session.company)) return <Navigate to={`/quotes/${id}`} replace />;
  if (!(hasRole(session, "admin", "office", "estimator") && can(session, "sales"))) {
    return (
      <>
        <BackLink to="/roofing">Roofing</BackLink>
        <NoAccess title="Roofing" />
      </>
    );
  }
  return <RoofProject />;
}

function RoofProject() {
  const { id = "" } = useParams();
  const session = useSession();
  const estimate = useEstimateQuote(id);
  const project = useRoofProject(id);
  useFreshEstimate(id);
  const refresh = useRefreshProject(id);
  const team = useTeam();
  const navigate = useNavigate();
  const preview = useOpenPreview(id);
  const seesInvoices = hasRole(session, "admin", "office");
  const invoices = useJobInvoices(project.data?.jobs[0] ?? null, seesInvoices);
  const pictures = usePictures([estimate.data?.takeoff?.snapshot_path]);
  const visitWhen = useSiteVisitWhen(id);
  useScrollToHash(Boolean(estimate.data && project.data));
  // Out with the homeowner, or out on the roof: their answer shows here when it comes.
  const awaiting = estimate.data ? ["waiting", "accepted", "exact"].includes(rangeState(estimate.data.quote)) : false;
  useWatchProject(id, awaiting);
  const [sending, setSending] = useState<{ mode: SendMode; startWith?: SendChannel } | null>(null);

  if (estimate.isPending || project.isPending) return <DetailSkeleton />;
  if (!estimate.data || !project.data) {
    return (
      <>
        <BackLink to={ROOFING.path}>{ROOFING.name}</BackLink>
        <ErrorState
          error={estimate.error ?? project.error}
          onRetry={() => {
            void estimate.refetch();
            void project.refetch();
          }}
        />
      </>
    );
  }

  const { quote, takeoff } = estimate.data;
  const extras = project.data;
  const tz = session.company.timezone;
  const { steps, step } = stepsFor(ROOF_STEPS, roofStep({ ...quote, jobs: extras.jobs }, takeoff, invoices.data ?? []), seesInvoices);
  // With the job's invoices, so a finished job with one unsent or unpaid doesn't read "Done".
  const stage = projectStage({ ...quote, jobs: extras.jobs.map((j, i) => (i === 0 ? { ...j, invoices: invoices.data } : j)) }, Boolean(takeoff));
  const at = (s: RoofStepId) => ROOF_STEPS.findIndex((x) => x.id === s);
  const done = (s: RoofStepId) => step === "done" || at(step) > at(s);
  const reached = (s: RoofStepId) => step === "done" || at(step) >= at(s);
  const label = (s: RoofStepId) => ROOF_STEPS[at(s)]!.label;
  const measureLink = measureLinkFor(ROOFING, quote, takeoff);
  // Who goes out: the one booked, else whoever signed for the business.
  const approval = readApproval(quote.approval);
  const salesperson = personName(team.data, quote.salesperson_id) ?? approval?.company?.name ?? null;
  // The homeowner signed it themselves before it was archived: the quote keeps it as the record.
  const signedThenArchived = quote.status === "archived" && Boolean(approval && approval.method !== "manual" && (approval.signature || approval.name));
  // The lines the option shown is made of (with options), else the estimate's.
  const lineCount = quote.lines.filter((l) => counts(l, quote.option_id)).length;
  const estimateStatus = quote.options.length
    ? `${quote.options.length} options`
    : lineCount
      ? `${lineCount} ${lineCount === 1 ? "line" : "lines"} · ${formatMoney(quote.subtotal)}`
      : reached("estimate")
        ? "Not priced yet"
        : ROOFING.takeoff.after;
  const send = (mode: SendMode, startWith?: SendChannel) => setSending({ mode, startWith });
  const takeoffStatus = takeoff
    ? `Updated ${timeAgo(takeoff.updated_at)}`
    : quote.measure_on_site_at
      ? ["Measure on site", firstName(personName(team.data, quote.salesperson_id))].filter(Boolean).join(" · ")
      : "Not measured yet";
  const Who = capital(homeownerName(quote.client?.display_name));
  const job = extras.jobs[0] ?? null;

  return (
    <>
      <DetailHeader
        crumb={{ to: ROOFING.path, label: ROOFING.name }}
        title={quote.title}
        status={<StatusPill label={stage.label} tone={stage.tone} />}
        meta={[
          quote.client && <Link key="client" className={styles.metaLink} to={`/clients/${quote.client.id}`}>{quote.client.display_name}</Link>,
          quote.property ? addressLine(quote.property) : null,
          quote.number ? `Estimate #${quote.number}` : null,
        ]}
        actions={<Link className="btn" to={`/quotes/${quote.id}`}><Icon name="quote" size={16} />Open the quote</Link>}
        more={[
          { label: `See what ${Who} sees`, icon: "eye", kbd: "P", disabled: !isPriced(quote) || preview.isPending, onSelect: () => preview.mutate(blankTab()) },
          { label: takeoff ? "Measure again" : "Measure the roof", icon: "ruler", kbd: "M", hidden: !measureLink || isReportRoof(takeoff), onSelect: () => navigate(measureLink!) },
          { label: quote.priced_on_site_at ? "Open the site visit" : "Start the site visit", icon: "tablet", kbd: "V", hidden: !reached("visit") || rangeState(quote) === "signed" || rangeState(quote) === "closed" || !quote.lines.length, onSelect: () => navigate(`/roofing/${quote.id}/visit`) },
          { separator: true },
          { label: "Open the client", icon: "user", hidden: !quote.client, onSelect: () => navigate(`/clients/${quote.client!.id}`) },
          { label: job?.number ? `Open job #${job.number}` : "Open the job", icon: "job", hidden: !job, onSelect: () => navigate(`/jobs/${job!.id}`) },
        ]}
      />

      <FlowProgress steps={steps} step={step} />
      {(quote.status === "lost" || quote.status === "archived") && (
        <div className="callout callout-danger" role="status">
          <Icon name="alert" size={16} />
          {signedThenArchived ? (
            <span className="grow">This estimate was signed, then archived. It stays as it was signed: <Link to={`/quotes/${quote.id}`}>copy it as a new draft from the quote</Link> to pick the work up again.</span>
          ) : (
            <span className="grow">This estimate was marked {quote.status === "lost" ? "lost" : "archived"}. <Link to={`/quotes/${quote.id}`}>Reopen it from the quote</Link> to pick it up again.</span>
          )}
        </div>
      )}

      <DetailColumns grouped>
        <StepCard
          id="takeoff"
          n={1}
          title={label("takeoff")}
          status={takeoffStatus}
          done={Boolean(takeoff)}
          current={step === "takeoff"}
          action={
            // A roof typed in from a report goes back to its numbers, not to the map.
            takeoff && (isReportRoof(takeoff) ? (
              <RoofReportButton quote={quote} takeoff={takeoff} label="Change the numbers" icon />
            ) : (
              measureLink && <Link className={styles.stepAction} to={measureLink}><Icon name="edit" size={14} /><span className={styles.actionWords}>Measure again</span></Link>
            ))
          }
        >
          {!takeoff && quote.measure_on_site_at ? (
            <MeasureOnSiteCard quote={quote} measureLink={measureLink} canSell />
          ) : !takeoff ? (
            <div className={styles.stepBody}>
              <p className={styles.stepLead}>{ROOFING.takeoff.text}</p>
              <div className={styles.tools}>
                {measureLink && <Link className={step === "takeoff" ? "btn btn-primary" : "btn"} to={measureLink}><Icon name="area" size={16} />{ROOFING.takeoff.start}</Link>}
                <RoofReportButton quote={quote} label="Enter measurements from a report" button />
                <CantMeasureButton quote={quote} />
              </div>
            </div>
          ) : (
            <RoofCard takeoff={takeoff} picture={takeoff.snapshot_path ? pictures.data?.[takeoff.snapshot_path] : undefined} />
          )}
        </StepCard>

        <StepCard id="estimate" n={2} title={label("estimate")} status={estimateStatus} done={done("estimate")} current={step === "estimate"}>
          {!takeoff && !quote.lines.length ? (
            <p className={styles.note}>{quote.options.length ? `Measure the roof first; each of the ${quote.options.length} options is priced from its package once it's measured.` : ROOFING.takeoff.first}</p>
          ) : (
            <EstimateStep
              quote={quote}
              takeoff={takeoff}
              packageName={extras.package?.name ?? null}
              salesperson={salesperson}
              canSell
              fetching={estimate.isFetching}
              refresh={refresh}
              onSend={send}
            />
          )}
        </StepCard>

        <StepCard id="range" n={3} title={label("range")} status={rangeStepStatus(quote, quote.client?.display_name, tz)} done={done("range")} current={step === "range"}>
          <RangeStep quote={quote} salesperson={salesperson} canSell refresh={refresh} onSend={send} />
        </StepCard>

        <StepCard id="visit" n={4} title={label("visit")} status={visitStepStatus({ ...quote, sent_at: extras.sent_at, approval: readApproval(quote.approval) }, quote.client?.display_name, tz, undefined, visitWhen)} done={done("visit")} current={step === "visit"}>
          <VisitStep quote={quote} extras={extras} salesperson={salesperson} current={step === "visit"} canSell onSend={send} />
        </StepCard>

        <StepCard id="schedule" n={5} title={label("schedule")} status={job ? `Job #${job.number}${toSchedule(job) ? ", nothing scheduled yet" : ""}` : quote.status === "approved" ? "Ready to schedule" : "After it's signed"} done={Boolean(job) && !toSchedule(job)} current={step === "schedule"}>
          <RoofSchedule quote={quote} extras={extras} invoices={invoices.data} canSell current={step === "schedule"} refresh={refresh} />
        </StepCard>

        {seesInvoices && (
          <StepCard id="invoice" n={6} title={label("invoice")} status={invoiceStatus(job, invoices.data)} done={step === "done"} current={step === "invoice"}>
            <InvoiceStepBody job={job} invoices={invoices.data} primary={step === "invoice"} />
          </StepCard>
        )}
      </DetailColumns>

      {sending && (
        <SendEstimateDialog
          quote={quote}
          mode={sending.mode}
          startWith={sending.startWith}
          onClose={() => setSending(null)}
          onSent={refresh}
        />
      )}
    </>
  );
}

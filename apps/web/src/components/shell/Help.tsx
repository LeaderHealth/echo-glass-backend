/** Help links to the team's guides and the framework documentation for the current screen. */
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { hasRole, isSub, useSession } from "@/lib/session";
import { Icon, type IconName } from "../ui/Icon";
import { SHEET_QUERY } from "../ui/menuModel";
import { t } from "@/lib/i18n";

const DOCS = "https://crewtavo.com/docs/";

// The docs page for each screen, by the first part of its address.
const PAGES: Record<string, string> = {
  "": "getting-started/home-screen",
  schedule: "jobs/schedule-and-routes",
  clients: "clients/clients-and-properties",
  requests: "sales/requests",
  quotes: "sales/quotes",
  pipeline: "sales/sales-board",
  measure: "measuring/measure-yards-and-roofs",
  paving: "measuring/paving-takeoffs",
  roofing: "measuring/roofing-estimates",
  jobs: "jobs/jobs-and-recurring-service",
  invoices: "billing/invoices",
  payouts: "billing/invoices",
  finance: "billing/finance-and-metrics",
  metrics: "billing/finance-and-metrics",
  reports: "billing/finance-and-metrics",
  marketing: "clients/marketing",
  messages: "clients/messages",
  automations: "clients/automations",
  booking: "sales/booking-form-on-your-website",
  timesheets: "team/timesheets-and-pay",
  equipment: "jobs/equipment",
  kb: "team/knowledge-base",
  subs: "team/subcontractors",
  apps: "connections/apps",
  chat: "connections/team-chat",
  drive: "connections/drive",
  applicants: "connections/careers",
  website: "connections/sveltia-cms",
  field: "field/your-day-in-the-field",
};

// Settings, by tab.
const SETTINGS: Record<string, string> = {
  profile: "team/your-profile-and-phone",
  company: "getting-started/company-settings",
  hosting: "hosting/settings",
  storage: "hosting/storage",
  team: "team/invite-your-team",
  roles: "team/roles-and-permissions",
  crews: "jobs/crews-and-checklists",
  checklists: "jobs/crews-and-checklists",
  prices: "sales/price-list",
  templates: "sales/estimate-templates",
  contracts: "sales/contract-terms",
  email: "connections/email",
  calendars: "connections/google-calendar",
  assistants: "connections/claude-and-chatgpt",
  payments: "connections/stripe",
};

/** The docs page about this screen ("billing/invoices"), or null when there isn't one. */
export function docsPage(pathname: string, search: string, sub = false): string | null {
  const first = pathname.split("/")[1] ?? "";
  if (first === "field" && sub) return "field/subcontractor-guide";
  if (first === "settings") return SETTINGS[new URLSearchParams(search).get("tab") ?? ""] ?? null;
  return PAGES[first] ?? null;
}

/** Opens Help from elsewhere (the phone's More sheet, where the team finds it). */
let opener: (() => void) | null = null;
export const openHelp = () => opener?.();

/** Whether the shell's popovers are the phone's sheets rather than dropping from their buttons: the same width a menu turns into a sheet at. */
export const phoneLayout = () => window.matchMedia(SHEET_QUERY).matches;

export function HelpButton({ buttonClassName = "icon-btn" }: { buttonClassName?: string }) {
  const session = useSession();
  const location = useLocation();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const sub = isSub(session);
  const admin = hasRole(session, "admin");
  const page = docsPage(location.pathname, location.search, sub);

  useEffect(() => {
    const p = panel.current;
    if (!p) return;
    opener = () => {
      try {
        p.showPopover();
      } catch {
        // Already open.
      }
    };
    const onToggle = (e: Event) => {
      const isOpen = (e as Event & { newState: string }).newState === "open";
      setOpen(isOpen);
      if (!isOpen) return;
      // A phone's sheet sits at the bottom (base.css); a computer's drops from the ?.
      const r = button.current?.getBoundingClientRect();
      if (phoneLayout() || !r?.width) {
        p.style.top = p.style.left = "";
        return;
      }
      p.style.top = `${r.bottom + 8}px`;
      p.style.left = `${Math.max(12, Math.min(window.innerWidth - p.offsetWidth - 12, r.right - p.offsetWidth))}px`;
    };
    p.addEventListener("toggle", onToggle);
    return () => {
      opener = null;
      p.removeEventListener("toggle", onToggle);
    };
  }, []);

  const close = () => panel.current?.hidePopover();

  return (
    <>
      <button ref={button} type="button" className={buttonClassName} aria-label={t("Help")} title={t("Help")} popovertarget={id} aria-expanded={open}>
        <Icon name="help" size={20} />
      </button>
      <div ref={panel} id={id} className="panel help-panel" popover="auto" role="dialog" aria-label={t("Help")}>
        <span className="sheet-grab" aria-hidden="true" />
        <h2 className="sheet-title">{t("Help")}</h2>
        <div className="help-list">
          {!sub && <HelpRow icon="clipboard" title={t("Your company's guides")} to="/kb" onClick={close} />}
          {page && <HelpRow icon="book" title={t("Docs for this screen")} href={`${DOCS}${page}/`} onClick={close} />}
          <HelpRow icon="book" title={t("Terms and license")} to="/license" onClick={close} />
        </div>
        {!admin && <p className="help-foot">{t("Stuck on something else? Ask someone at {company}.", { company: session.company.name })}</p>}
      </div>
    </>
  );
}

/** A row of Help: a menu's look (a 15px icon, 13px words), and an arrow out for what opens in a new tab. */
function HelpRow({ icon, title, href, to, onClick }: { icon: IconName; title: string; href?: string; to?: string; onClick: () => void }) {
  const inside = (
    <>
      <Icon name={icon} size={16} />
      <span className="help-row-text">
        {title}
      </span>
      {href && <span className="help-row-out"><Icon name="arrowUpRight" size={14} /></span>}
    </>
  );
  return to ? (
    <Link className="help-row" to={to} onClick={onClick}>{inside}</Link>
  ) : (
    <a className="help-row" href={href} target="_blank" rel="noopener noreferrer" onClick={onClick}>{inside}</a>
  );
}

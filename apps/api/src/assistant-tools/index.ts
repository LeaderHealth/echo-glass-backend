/** Every tool the MCP server (mcp.ts) offers, by name. */
import { automationTools } from "./automations";
import { bookingTools } from "./booking";
import { checklistTools } from "./checklists";
import { clientTools } from "./clients";
import { companyTools } from "./company";
import { customFieldTools } from "./customFields";
import { crewTools } from "./crews";
import { guideTools } from "./guides";
import { helpTools } from "./help";
import { invoiceTools } from "./invoices";
import { jobTools } from "./jobs";
import { marketingTools } from "./marketing";
import { measurementTools } from "./measurements";
import { payTools } from "./pay";
import { priceTools } from "./prices";
import { propertyEquipmentTools } from "./propertyEquipment";
import { quoteTools } from "./quotes";
import { recordTools } from "./records";
import { reportTools } from "./reports";
import { scheduleTools } from "./schedule";
import { templateTools } from "./templates";
import { teamTools } from "./team";
import { timeTools } from "./time";
import { weatherTools } from "./weather";
import type { AnyTool } from "./tool";

export const TOOLS: Record<string, AnyTool> = {
  ...recordTools,
  ...clientTools,
  ...propertyEquipmentTools,
  ...jobTools,
  ...scheduleTools,
  ...reportTools,
  ...quoteTools,
  ...measurementTools,
  ...invoiceTools,
  ...teamTools,
  ...timeTools,
  ...payTools,
  ...companyTools,
  ...customFieldTools,
  ...priceTools,
  ...crewTools,
  ...checklistTools,
  ...weatherTools,
  ...bookingTools,
  ...guideTools,
  ...helpTools,
  ...automationTools,
  ...templateTools,
  ...marketingTools,
};

export { friendly, rows, type AnyTool, type ToolContext } from "./tool";

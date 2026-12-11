import { describe, expect, it } from "vitest";
import { docsPage } from "../src/components/shell/Help";

describe("docsPage", () => {
  it("finds the page for a screen, a record on it, and a Settings tab", () => {
    expect(docsPage("/", "")).toBe("getting-started/home-screen");
    expect(docsPage("/invoices/8c1d", "")).toBe("billing/invoices");
    expect(docsPage("/settings", "?tab=roles")).toBe("team/roles-and-permissions");
  });
  it("sends a sub to their own guide, and has none for a screen without a page", () => {
    expect(docsPage("/field/paperwork", "", true)).toBe("field/subcontractor-guide");
    expect(docsPage("/field", "")).toBe("field/your-day-in-the-field");
    expect(docsPage("/settings", "")).toBeNull();
    expect(docsPage("/license", "")).toBeNull();
  });
});

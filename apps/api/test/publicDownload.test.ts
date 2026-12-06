import { describe, expect, it } from "vitest";
import { PrivateAddressError, publicDownload } from "../src/lib/publicHttp";

// A file at a link someone else gave Crewtavo (a texted picture's): from the public internet only.
// Names are checked again as they're looked up for the connection (publicLookup, calendars.test.ts).
describe("publicDownload", () => {
  it("never reaches this server, its network or a cloud's metadata service", async () => {
    for (const link of ["https://localhost/a.jpg", "https://169.254.169.254/latest/meta-data", "https://10.0.0.5/a.jpg", "https://[::1]/a.jpg", "https://printer.local/a.jpg"]) {
      await expect(publicDownload(link, 1000, AbortSignal.timeout(1000)), link).rejects.toBeInstanceOf(PrivateAddressError);
    }
  });

  it("takes https links only", async () => {
    await expect(publicDownload("http://media.example.com/a.jpg", 1000, AbortSignal.timeout(1000))).rejects.toThrow();
  });
});

/**
 * The processes PDFs are made in (pdf/threads.ts): how many at once, and a process stopped when it
 * takes too long while the server's own thread keeps answering. A stand-in script plays the PDF's
 * process (fixtures/pdf-thread.mjs); documentPdf.test.ts makes real PDFs in one.
 */
import { describe, expect, it } from "vitest";
import { Busy, gate, onProcess, TookTooLong } from "../src/pdf/threads";

const SCRIPT = new URL("./fixtures/pdf-thread.mjs", import.meta.url);
const limits = { timeoutMs: 5_000, memoryMb: 64 };

describe("a PDF's process", () => {
  it("answers what the process sends back, given what it's sent", async () => {
    expect(await onProcess(SCRIPT, "hello", { fonts: "/fonts/" }, limits)).toEqual({ echo: "hello", data: { fonts: "/fonts/" } });
  });

  it("is stopped when it takes too long, while this thread keeps answering", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const started = Date.now();
    await expect(onProcess(SCRIPT, "spin", null, { ...limits, timeoutMs: 500 })).rejects.toBeInstanceOf(TookTooLong);
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(4_000);
    // The thread that runs everything else was free the whole time.
    expect(ticks).toBeGreaterThan(5);
  });

  it("fails when the process stops or throws without answering, saying why", async () => {
    await expect(onProcess(SCRIPT, "exit", null, limits)).rejects.toThrow(/exit code 3/);
    await expect(onProcess(SCRIPT, "throw", null, limits)).rejects.toThrow(/exit code 1.*Broke/s);
  });

  it("doesn't hand the process the server's secrets", async () => {
    process.env.CREWTAVO_TEST_SECRET = "shh";
    try {
      const { env } = await onProcess<{ env: string[] }>(SCRIPT, "env", null, limits);
      // Nothing of the server's (macOS gives every process __CF_USER_TEXT_ENCODING of its own).
      expect(env).not.toContain("CREWTAVO_TEST_SECRET");
      expect(env).not.toContain("PATH");
    } finally {
      delete process.env.CREWTAVO_TEST_SECRET;
    }
  });
});

describe("how many PDFs are made at once", () => {
  it("lets so many through, has a few more wait their turn in order, and turns the rest away", async () => {
    const turn = gate(2, 1);
    const first = await turn();
    const second = await turn();
    const order: string[] = [];
    const third = turn().then((done) => (order.push("third"), done));
    await expect(turn()).rejects.toBeInstanceOf(Busy);
    expect(order).toEqual([]);
    first();
    // Done twice is done once: it doesn't let two more in.
    first();
    const thirdDone = await third;
    expect(order).toEqual(["third"]);
    const fourth = turn();
    await expect(turn()).rejects.toBeInstanceOf(Busy);
    second();
    thirdDone();
    (await fourth)();
    // All done: two at once again, and the next one waits.
    const a = await turn();
    const b = await turn();
    let waited = false;
    const c = turn().then((done) => ((waited = true), done));
    await Promise.resolve();
    expect(waited).toBe(false);
    a();
    (await c)();
    b();
    expect(waited).toBe(true);
  });
});

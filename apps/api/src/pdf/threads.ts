/**
 * Making a PDF takes the processor for as long as it takes. On the server's own thread it would hold
 * up everything else it answers (the API, the database's gateway, the Client Hub, webhooks) until
 * it's done, so PDFs are made in processes of their own: a few at once, each stopped when it takes
 * too long. More wait their turn, up to a point; past it they're told to try again.
 *
 * A process rather than a thread: Typst, which lays the PDF out, is native code that keeps memory a
 * thread can't give back (about 5 MB a PDF), and a thread can't be stopped while it's in there. A
 * process gives all its memory back when it ends, and is stopped whatever it's doing.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Every place to make one is taken and as many are waiting as may: try again in a moment. */
export class Busy extends Error {
  constructor() {
    super("Too many PDFs are being made at once.");
  }
}

/** It took longer than it may, so its thread was stopped. */
export class TookTooLong extends Error {
  constructor(ms: number) {
    super(`Making the PDF took longer than its ${ms / 1000} s.`);
  }
}

/**
 * Lets `size` through at once and `waiting` more wait their turn, in order; any more are Busy. Each
 * one let through is handed the function to call when it's done, which lets the next one in.
 */
export function gate(size: number, waiting: number): () => Promise<() => void> {
  let running = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    const turn = queue.shift();
    if (turn) turn();
    else running--;
  };
  return async () => {
    if (running < size) running++;
    else if (queue.length < waiting) await new Promise<void>((resolve) => queue.push(resolve));
    else throw new Busy();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      next();
    };
  };
}

export interface ProcessLimits {
  /** How long it may take, from the process starting to its answer. */
  timeoutMs: number;
  /** The most memory its JavaScript may hold (V8's old generation), in MB: past it, the process stops. */
  memoryMb: number;
}

/** The most of what a process writes to stderr that's kept, to say why it stopped. */
const MOST_STDERR = 2000;

/**
 * Runs the script `file` in a process of its own (Node's, with the server's time zone and nothing
 * else of its environment), sends it `{ data, message }`, and answers what it sends back. The process
 * is stopped as soon as it answers, fails, or runs out of time, whatever it's doing.
 */
export function onProcess<T>(file: URL, message: unknown, data: unknown, limits: ProcessLimits): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const child = fork(fileURLToPath(file), [], {
      execArgv: [`--max-old-space-size=${limits.memoryMb}`],
      env: process.env.TZ ? { TZ: process.env.TZ } : {},
      // Pictures go over as the bytes they are.
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MOST_STDERR);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      done();
    };
    timer = setTimeout(() => settle(() => reject(new TookTooLong(limits.timeoutMs))), limits.timeoutMs);
    child.once("message", (reply: T) => settle(() => resolve(reply)));
    child.once("error", (error) => settle(() => reject(error)));
    // Its stderr may still be arriving: "close" comes once it has all come.
    child.once("close", (code, signal) => settle(() => reject(new Error(`The PDF's process stopped before it answered (${code === null ? signal : `exit code ${code}`}).${stderr.trim() ? ` ${stderr.trim()}` : ""}`))));
    child.send({ data, message });
  });
}

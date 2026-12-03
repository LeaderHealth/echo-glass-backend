/**
 * Drawing an estimate or invoice as a PDF with Typst (document.typ, from what document.ts works out),
 * once its pictures are loaded (services/documentPdf.ts). It takes the processor for as long as it
 * takes, so the server runs it on a thread of its own (worker.ts); it reads nothing but what it's
 * given, the template and the fonts.
 */
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { NodeCompiler } from "@myriaddreamin/typst-ts-node-compiler";
import type { TemplateSettings } from "@crewtavo/core/documents";
import type { DocumentCompany, DocumentData } from "../../../web/src/features/documents/types";
import { documentView, type Pic, type PdfPicture } from "./document";

/**
 * Figtree in each weight the document uses, then Noto Sans for Vietnamese (ễ, ơ, đ): each letter
 * is printed in the first that has it. The classic look's Libertinus Serif is built into Typst.
 */
const FONTS = ["Figtree-Regular", "Figtree-Italic", "Figtree-Medium", "Figtree-SemiBold", "Figtree-Bold", "Figtree-BoldItalic", ...["400-normal", "400-italic", "700-normal", "700-italic"].map((s) => `noto-sans-vietnamese-${s}`)];

/** The template: next to this file in the source, next to the bundle once built (scripts/build-server.mjs). */
const TEMPLATE = new URL("./document.typ", import.meta.url);

/** Where the template finds the pictures: a folder that's only in memory, so it reads no file on the disk. */
const ROOT = "/crewtavo-pdf";

/** What to draw: the document as the page sent it, and its pictures by the URL it has for each (null for one left off). */
export interface RenderJob {
  template: TemplateSettings;
  company: DocumentCompany;
  data: DocumentData;
  currency: string;
  timeZone?: string;
  /** The business's country (companies.country), whose way the dates are written. */
  country?: string | null;
  pictures: Array<[string, PdfPicture | null]>;
}

/** Samples in each pixel, by a PNG's color type: gray, RGB, palette, gray and alpha, RGBA. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Whether a PNG's pixel data, unpacked, is no bigger than its header says it is. The PDF's maker unpacks a
 * PNG whole: a few KB packed tightly could unpack to
 * gigabytes. So this unpacks it first, stopping at the most its size allows.
 */
export function pngUnpacksToItsSize(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33) return false;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const channels = CHANNELS[bytes[25]!];
  if (!channels || !width || !height) return false;
  const bits = channels * bytes[24]!;
  // Each row's filter byte and samples; an interlaced picture's seven passes add a few bytes a row.
  const most = (Math.ceil((width * bits) / 8) + 1) * height + 4 * height + 64;
  const data: Uint8Array[] = [];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    if (at + 12 + length > bytes.length) return false;
    if (type === "IDAT") data.push(bytes.subarray(at + 8, at + 8 + length));
    if (type === "IEND") break;
    at += 12 + length;
  }
  try {
    inflateSync(Buffer.concat(data), { maxOutputLength: most });
    return true;
  } catch {
    return false;
  }
}

/** The PDF, as its bytes. A PNG that unpacks to more than its size is left off, as a picture that didn't load. */
export async function renderDocument(job: RenderJob, fontDir: string): Promise<Uint8Array> {
  const compiler = NodeCompiler.create({ workspace: ROOT, fontArgs: [{ fontBlobs: FONTS.map((f) => readFileSync(`${fontDir}${f}.ttf`)) }] });
  const pictures = new Map<string, Pic | null>();
  for (const [url, picture] of job.pictures) {
    // Bytes that came from another thread are a plain Uint8Array.
    const data = picture && Buffer.from(picture.src.data.buffer, picture.src.data.byteOffset, picture.src.data.byteLength);
    if (!picture || !data || (picture.src.format === "png" && !pngUnpacksToItsSize(data))) {
      pictures.set(url, null);
      continue;
    }
    const path = `/pictures/${pictures.size}.${picture.src.format}`;
    compiler.mapShadow(`${ROOT}${path}`, data);
    pictures.set(url, { path, width: picture.width, height: picture.height });
  }
  const { template, company, data, currency, timeZone, country } = job;
  const view = documentView({ template, company, data, currency, timeZone, country, pictures });
  const doc = compiler.compile({ mainFileContent: readFileSync(TEMPLATE, "utf8"), inputs: { data: JSON.stringify(view) } });
  const result = doc.result;
  if (!result) {
    const problems = compiler.fetchDiagnostics(doc.takeDiagnostics()!) as Array<{ message?: string; range?: string }>;
    throw new Error(`The PDF's template didn't lay out: ${problems.map((p) => `${p.message} (document.typ ${p.range})`).join("; ")}`);
  }
  const pdf = compiler.pdf(result);
  // Typst remembers what it worked out in a cache the whole process shares, every thread's PDFs
  // included, and keeps it until told: each PDF is made once, so nothing is kept.
  compiler.evictCache(0);
  return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
}

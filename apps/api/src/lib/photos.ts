/**
 * The server's photo work, in Rust (apps/api/photos) compiled to WebAssembly: decoding a JPEG or PNG,
 * turning, shrinking and padding it, and encoding it again as a JPEG. Several times quicker than
 * doing it in JavaScript, and a JPEG is decoded at only the size the result needs, so a thumbnail of
 * a 12 MP photo holds a fraction of its pixels. Still on the server's own thread: callers take
 * photos one at a time with the server free to answer requests between them (thumbnail.ts).
 *
 * photos.wasm sits next to the bundled server (dist/server/assets) and in apps/api/assets, built by
 * npm run build:photos. Each call gets a fresh instance, so the memory a photo needed goes with it:
 * WebAssembly's memory only ever grows, and a 50 MP photo needs 200 MB.
 */
import { readFileSync } from "node:fs";
import { assetDir } from "./reviewCard";

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  shrink(ptr: number, len: number, max: number, quality: number, maxPixels: number, always: number): number;
  share(ptr: number, len: number, orientation: number, max: number, pad: number, color: number, ratioMin: number, ratioMax: number, quality: number, maxPixels: number): number;
  encode(ptr: number, len: number, width: number, height: number, quality: number): number;
}

/** Why there's no JPEG: small enough already, not a JPEG or PNG, more pixels than allowed, or one that doesn't decode. */
export type PhotoProblem = "unchanged" | "format" | "too_large" | "broken";
export type PhotoResult = { body: Uint8Array; width: number; height: number; problem?: undefined } | { problem: PhotoProblem };

const PROBLEMS: Record<number, PhotoProblem> = { 1: "unchanged", 2: "format", 3: "too_large", 4: "broken" };

let compiled: WebAssembly.Module | undefined;

function run(bytes: Uint8Array, call: (wasm: Exports, ptr: number, len: number) => number): PhotoResult {
  compiled ??= new WebAssembly.Module(readFileSync(assetDir().photos));
  const wasm = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports;
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  let at: number;
  try {
    at = call(wasm, ptr, bytes.length);
  } catch {
    // It stopped part way (a trap): a picture it couldn't make sense of.
    return { problem: "broken" };
  }
  // Read after the call: the memory may have grown, and the old buffer with it.
  const [status, out, len, width, height] = new Uint32Array(wasm.memory.buffer, at, 5) as unknown as [number, number, number, number, number];
  if (status) return { problem: PROBLEMS[status] ?? "broken" };
  return { body: new Uint8Array(wasm.memory.buffer, out, len).slice(), width, height };
}

/**
 * A JPEG or PNG as a JPEG at most `max` px on its longer side. "unchanged" when it's that small
 * already, unless `always`; "too_large" past `maxPixels`.
 */
export const shrinkPhoto = (bytes: Uint8Array, o: { max: number; quality: number; maxPixels: number; always?: boolean }) =>
  run(bytes, (wasm, ptr, len) => wasm.shrink(ptr, len, o.max, o.quality, o.maxPixels, o.always ? 1 : 0));

/**
 * A photo for the business's social pages: turned as EXIF `orientation` says, at most `max` px on
 * its longer side and, with `pad`, padded with `color` into Instagram's shapes (`ratio`) or a square.
 */
export const sharePhoto = (bytes: Uint8Array, o: { orientation: number; max: number; pad?: "instagram" | "square"; color: [number, number, number]; ratio: { min: number; max: number }; quality: number; maxPixels: number }) =>
  run(bytes, (wasm, ptr, len) => wasm.share(ptr, len, o.orientation, o.max, o.pad === "instagram" ? 1 : o.pad === "square" ? 2 : 0, (o.color[0] << 16) | (o.color[1] << 8) | o.color[2], o.ratio.min, o.ratio.max, o.quality, o.maxPixels));

/** RGBA pixels as a JPEG. */
export const encodeJpeg = (rgba: Uint8Array, width: number, height: number, quality: number) => run(rgba, (wasm, ptr, len) => wasm.encode(ptr, len, width, height, quality));

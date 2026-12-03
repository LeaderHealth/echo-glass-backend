/**
 * A photo as the business's social pages get it (docs/marketing-plan.md, phase E): turned the right
 * way up, at most 2048 px on its longer side, and encoded again as a JPEG, which writes only JFIF, so
 * no EXIF (no GPS of a client's home), ICC profile or other metadata goes with it. Instagram's copy
 * is padded, never cropped, into the shapes it takes (4:5 to 1.91:1), and a carousel's to a square,
 * Instagram's crop for one.
 *
 * Made by the photo work in WebAssembly (lib/photos.ts), so the server stays one bundled file. JPEG
 * and PNG only: HEIC and WebP can't be marked OK to share (set_photo_shareable). One photo at a time,
 * as thumbnail.ts does, with the server free to answer requests between them.
 */
import { INSTAGRAM_RATIO } from "@crewtavo/core/social";
import { MOST_JPEG_SCANS, jpegScans, pngInterlaced } from "./pictureChecks";
import { sharePhoto } from "./photos";
import { isPng, pngSize } from "../services/logo";
import { isJpeg } from "../services/photos";

export const SHARE_MAX_PX = 2048;
/** Instagram takes 320 to 1440 px across. */
export const INSTAGRAM_MAX_PX = 1440;
const QUALITY = 85;
/** Bigger than any phone's photo: one this size is something else, and isn't decoded. */
const MAX_MEGAPIXELS = 50;

export type ShareImageProblem = "format" | "too_large" | "broken";
export class ShareImageError extends Error {
  override name = "ShareImageError";
  constructor(readonly kind: ShareImageProblem, message: string) {
    super(message);
  }
}

/**
 * The EXIF orientation of a JPEG (tag 0x0112 in its APP1 segment), 1 to 8, or 1 when it has none.
 * Read before the EXIF is thrown away, since the decoder doesn't turn the picture by itself and a
 * phone's photo would come out on its side.
 */
export function exifOrientation(bytes: Uint8Array): number {
  if (!isJpeg(bytes)) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    // The picture itself starts here: no more metadata.
    if (marker === 0xda || marker === 0xd9) break;
    const length = view.getUint16(at + 2);
    if (length < 2) break;
    const start = at + 4;
    if (marker === 0xe1 && start + 14 <= bytes.length && String.fromCharCode(...bytes.subarray(start, start + 4)) === "Exif" && bytes[start + 4] === 0 && bytes[start + 5] === 0) {
      const tiff = start + 6;
      const little = bytes[tiff] === 0x49;
      const u16 = (o: number) => view.getUint16(o, little);
      const u32 = (o: number) => view.getUint32(o, little);
      if (tiff + 8 > bytes.length) return 1;
      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > bytes.length) return 1;
      const count = u16(ifd);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > bytes.length) break;
        if (u16(entry) === 0x0112) {
          const value = u16(entry + 8);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
      return 1;
    }
    at = start + length - 2;
  }
  return 1;
}

const hexRgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0) as [number, number, number];

/** What the bytes are, when they're a format people send that can't be posted. */
function otherFormat(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 12 && ascii(4, 8) === "ftyp" && /^(heic|heix|hevc|mif1|msf1|avif)/.test(ascii(8, 12))) return "HEIC";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "WebP";
  if (bytes.length >= 6 && ascii(0, 3) === "GIF") return "GIF";
  if (bytes.length >= 4 && (ascii(0, 4) === "II*\0" || ascii(0, 4) === "MM\0*")) return "TIFF";
  return null;
}

const BROKEN = "This photo couldn't be read, so it can't be posted.";

/**
 * Throws ShareImageError for a photo that can't be posted, from its bytes alone: one that isn't a
 * JPEG or PNG, has more pixels than any phone's photo, or would take seconds or gigabytes to decode.
 */
function checkPhoto(bytes: Uint8Array): void {
  if (isJpeg(bytes)) {
    // One that would take seconds to decode (lib/pictureChecks.ts).
    if (jpegScans(bytes) > MOST_JPEG_SCANS) throw new ShareImageError("broken", `${BROKEN} Save it again as a JPEG and try that.`);
    return;
  }
  if (isPng(bytes)) {
    const [width, height] = pngSize(bytes);
    if (width * height > MAX_MEGAPIXELS * 1_000_000) throw new ShareImageError("too_large", "This photo is too large to post.");
    if (pngInterlaced(bytes)) throw new ShareImageError("format", "Interlaced PNG photos can't be posted. Save it again as a JPEG, or as a PNG that isn't interlaced.");
    return;
  }
  const other = otherFormat(bytes);
  throw new ShareImageError("format", other ? `${other} photos can't be posted. Only JPEG and PNG photos can.` : "Only JPEG and PNG photos can be posted.");
}

export interface SharedJpeg {
  body: Uint8Array;
  width: number;
  height: number;
}

export interface ShareOptions {
  /** The longer side's most, 2048 px by default (Instagram's copies 1440). */
  max?: number;
  /** "instagram": padded into Instagram's shapes; "square": padded to 1:1, a carousel's. */
  pad?: "instagram" | "square";
  /** What the padding is: the brand colour or a light grey (packages/core/src/social.ts padColor). */
  padColor?: string;
}

function make(bytes: Uint8Array, options: ShareOptions): SharedJpeg {
  checkPhoto(bytes);
  const made = sharePhoto(bytes, {
    orientation: exifOrientation(bytes),
    max: options.max ?? (options.pad ? INSTAGRAM_MAX_PX : SHARE_MAX_PX),
    pad: options.pad,
    color: hexRgb(options.padColor ?? "#efeeea"),
    ratio: INSTAGRAM_RATIO,
    quality: QUALITY,
    maxPixels: MAX_MEGAPIXELS * 1_000_000,
  });
  if (!made.problem) return made;
  if (made.problem === "too_large") throw new ShareImageError("too_large", "This photo is too large to post.");
  throw new ShareImageError("broken", BROKEN);
}

let queue: Promise<unknown> = Promise.resolve();

/** A photo made ready to post. Throws ShareImageError for one that can't be: its format, too large or broken. */
export function shareJpeg(bytes: Uint8Array, options: ShareOptions = {}): Promise<SharedJpeg> {
  const next = queue
    // Back to the event loop first, so requests waiting on it go ahead of the next photo.
    .then(() => new Promise((resolve) => setImmediate(resolve)))
    .then(() => make(bytes, options));
  queue = next.catch(() => undefined);
  return next;
}

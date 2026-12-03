/**
 * A photo made small enough for a card: at most 480 px on its longer side, as a JPEG. ABC Supply's
 * product photos come at up to a megabyte each; a card on a phone needs a few dozen kilobytes.
 * Made by the photo work in WebAssembly (lib/photos.ts), which decodes a big JPEG at only the size
 * the thumbnail needs.
 *
 * Photos are made small one at a time, with the server free to answer other requests between them.
 * A photo that isn't a JPEG, is small already, or doesn't decode is passed on as it came.
 */
import { MOST_JPEG_SCANS, jpegScans } from "./pictureChecks";
import { shrinkPhoto } from "./photos";

export const THUMBNAIL_PX = 480;
const QUALITY = 78;
const MAX_PIXELS = 40_000_000;

let queue: Promise<unknown> = Promise.resolve();

export function thumbnail(body: Uint8Array, type: string, max = THUMBNAIL_PX): Promise<{ body: Uint8Array; type: string }> {
  if (!/^image\/p?jpe?g/i.test(type)) return Promise.resolve({ body, type });
  const next = queue
    // Back to the event loop first, so requests waiting on it go ahead of the next photo.
    .then(() => new Promise((resolve) => setImmediate(resolve)))
    .then(() => shrink(body, max) ?? { body, type })
    .catch(() => ({ body, type }));
  queue = next;
  return next;
}

/** The photo at most `max` px on its longer side, as a JPEG; null when it's that small already. */
function shrink(body: Uint8Array, max: number): { body: Uint8Array; type: string } | null {
  // One that would take seconds to decode (lib/pictureChecks.ts) is passed on as it came.
  if (jpegScans(body) > MOST_JPEG_SCANS) return null;
  const small = shrinkPhoto(body, { max, quality: QUALITY, maxPixels: MAX_PIXELS });
  return small.problem ? null : { body: small.body, type: "image/jpeg" };
}

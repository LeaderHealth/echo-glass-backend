/**
 * Checks on a picture's own bytes before it's decoded in JavaScript (jpeg-js, pngjs), which runs on
 * the server's one thread. A JPEG made of a great many scans takes seconds to decode however few
 * bytes it has, as each scan is a pass over the whole picture; and pngjs inflates an interlaced PNG
 * whole, with no limit on how big it gets, where a megabyte can hold gigabytes of zeros.
 */

/** More scans than any camera, editor or encoder writes: libjpeg's progressive JPEGs have 10. */
export const MOST_JPEG_SCANS = 64;

/** How many scans a JPEG has: its start-of-scan markers (FF DA, which its coded data can't hold). */
export function jpegScans(bytes: Uint8Array): number {
  let scans = 0;
  for (let i = bytes.indexOf(0xff); i !== -1 && i + 1 < bytes.length; i = bytes.indexOf(0xff, i + 1)) {
    if (bytes[i + 1] === 0xda) scans += 1;
  }
  return scans;
}

/** Whether a PNG's header (IHDR, the first chunk) says its rows are interlaced. */
export const pngInterlaced = (bytes: Uint8Array): boolean =>
  bytes.length > 28 && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52 && bytes[28] !== 0;

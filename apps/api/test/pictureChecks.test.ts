import { deflateSync } from "node:zlib";
import { decode, encode } from "jpeg-js";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { previewPicture } from "../src/lib/linkPreview";
import { jpegScans, MOST_JPEG_SCANS, pngInterlaced } from "../src/lib/pictureChecks";
import { ShareImageError, shareJpeg } from "../src/lib/shareImage";
import { thumbnail } from "../src/lib/thumbnail";

/** A progressive grayscale JPEG, 2828 px square, of `scans` tiny scans that each pass over every block. */
function manyScans(scans: number): Uint8Array {
  const side = 2828;
  const parts: number[][] = [[0xff, 0xd8], [0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array(64).fill(1)], [0xff, 0xc2, 0x00, 0x0b, 0x08, side >> 8, side & 255, side >> 8, side & 255, 0x01, 0x01, 0x11, 0x00]];
  const table = (cls: number, symbol: number) => {
    const lengths = new Array(16).fill(0);
    lengths[0] = 1;
    const body = [cls << 4, ...lengths, symbol];
    parts.push([0xff, 0xc4, 0x00, body.length + 2, ...body]);
  };
  table(0, 0x00);
  table(1, 0xe0);
  const bits: number[] = [];
  for (let n = 0; n < 4; n++) bits.push(0, ...new Array(14).fill(1));
  while (bits.length % 8) bits.push(1);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    const byte = bits.slice(i, i + 8).reduce((v, b) => (v << 1) | b, 0);
    data.push(byte);
    if (byte === 0xff) data.push(0x00);
  }
  for (let s = 0; s < scans; s++) parts.push([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00, ...data]);
  parts.push([0xff, 0xd9]);
  return new Uint8Array(parts.flat());
}

/** A 1000 px square interlaced PNG whose image data inflates to `megabytes` of zeros. */
function interlacedZeros(megabytes: number): Uint8Array {
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    typed.copy(out, 4);
    out.writeUInt32BE(crc(typed), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1000, 0);
  header.writeUInt32BE(1000, 4);
  header[8] = 8;
  header[9] = 6;
  header[12] = 1;
  const body = deflateSync(Buffer.alloc(megabytes * 1024 * 1024), { level: 9 });
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", body), chunk("IEND", Buffer.alloc(0))]));
}

const photo = () => {
  const width = 300;
  const height = 200;
  const data = Buffer.alloc(width * height * 4, 180);
  return { width, height, data };
};

describe("pictures checked before they're decoded", () => {
  it("counts a JPEG's scans, and reads an interlaced PNG's header", () => {
    expect(jpegScans(new Uint8Array(encode(photo(), 80).data))).toBe(1);
    expect(jpegScans(manyScans(500))).toBe(500);
    const plain = new PNG({ width: 4, height: 4 });
    expect(pngInterlaced(new Uint8Array(PNG.sync.write(plain)))).toBe(false);
    expect(pngInterlaced(interlacedZeros(1))).toBe(true);
    expect(pngInterlaced(new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it("doesn't decode a JPEG of thousands of scans for a link preview, a thumbnail or a post", async () => {
    const bytes = manyScans(MOST_JPEG_SCANS * 30);
    const started = performance.now();
    expect(await previewPicture(bytes)).toBeNull();
    expect((await thumbnail(bytes, "image/jpeg")).body).toBe(bytes);
    await expect(shareJpeg(bytes)).rejects.toThrow(ShareImageError);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("doesn't inflate an interlaced PNG, which could hold gigabytes", async () => {
    const bytes = interlacedZeros(200);
    const started = performance.now();
    expect(await previewPicture(bytes)).toBeNull();
    await expect(shareJpeg(bytes)).rejects.toThrow(/Interlaced PNG/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("still previews an ordinary JPEG and PNG", async () => {
    expect(await previewPicture(new Uint8Array(encode(photo(), 80).data))).toMatch(/^data:image\/jpeg;base64,/);
    const png = new PNG(photo());
    png.data = photo().data;
    expect(await previewPicture(new Uint8Array(PNG.sync.write(png)))).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("makes a phone-sized photo a small JPEG for a card, and passes on one that's small already", async () => {
    const [width, height] = [4032, 3024];
    const data = new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 3 ? 255 : (i >> 6) & 255));
    const big = new Uint8Array(encode({ data, width, height }, 85).data);
    const small = await thumbnail(big, "image/jpeg");
    expect(small.type).toBe("image/jpeg");
    expect(small.body.length).toBeLessThan(big.length / 4);
    expect([decode(small.body).width, decode(small.body).height]).toEqual([480, 360]);
    const tiny = new Uint8Array(encode(photo(), 80).data);
    expect((await thumbnail(tiny, "image/jpeg")).body).toBe(tiny);
  });
});

//! The server's photo work, compiled to WebAssembly (apps/api/src/lib/photos.ts loads it): a JPEG or
//! PNG decoded, turned the way its EXIF says, shrunk, padded and encoded again as a JPEG, which
//! writes only JFIF, so no EXIF (no GPS of a client's home) or other metadata goes with it.
//!
//! A JPEG is decoded at 1/2, 1/4 or 1/8 of its size when that's still at least as big as the result
//! needs, so a thumbnail of a phone's 12 MP photo never holds the whole photo's pixels.
//!
//! Each call runs on a fresh instance (photos.ts), so the memory one photo needed goes with it:
//! nothing here is freed, and nothing is kept from one call to the next.

use std::io::Cursor;

use jpeg_decoder::PixelFormat;

/// What a call answers, at the address it returns: how it went, then the JPEG it made.
#[repr(C)]
pub struct Out {
    status: u32,
    ptr: u32,
    len: u32,
    width: u32,
    height: u32,
}

pub const OK: u32 = 0;
/// Small enough already, so the photo is used as it came.
pub const UNCHANGED: u32 = 1;
/// Neither a JPEG nor a PNG.
pub const FORMAT: u32 = 2;
/// More pixels than the caller allows.
pub const TOO_LARGE: u32 = 3;
/// It looks like a JPEG or PNG but doesn't decode.
pub const BROKEN: u32 = 4;

/// RGBA pixels, row by row.
pub struct Image {
    pub data: Vec<u8>,
    pub width: usize,
    pub height: usize,
}

/// Room for `len` bytes, for the caller to write a photo into.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut bytes = Vec::<u8>::with_capacity(len);
    let ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    ptr
}

fn answer(result: Result<(Vec<u8>, usize, usize), u32>) -> *const Out {
    let (status, data, width, height) = match result {
        Ok((data, width, height)) => (OK, data, width, height),
        Err(status) => (status, Vec::new(), 0, 0),
    };
    let out = Box::new(Out { status, ptr: data.as_ptr() as u32, len: data.len() as u32, width: width as u32, height: height as u32 });
    std::mem::forget(data);
    Box::into_raw(out)
}

/// A thumbnail or a link's picture: the photo at most `max` px on its longer side, as a JPEG.
/// UNCHANGED when it's that small already, unless `always` (a link's picture is always made again).
///
/// # Safety
/// `ptr` and `len` must be a photo the caller wrote into memory from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn shrink(ptr: *const u8, len: usize, max: u32, quality: u8, max_pixels: u32, always: u32) -> *const Out {
    let bytes = std::slice::from_raw_parts(ptr, len);
    answer(shrink_photo(bytes, max as usize, quality, max_pixels as u64, always != 0))
}

pub fn shrink_photo(bytes: &[u8], max: usize, quality: u8, max_pixels: u64, always: bool) -> Result<(Vec<u8>, usize, usize), u32> {
    let image = decode(bytes, max, max_pixels, !always)?;
    jpeg(&shrink_to(image, max), quality)
}

/// A photo for the business's social pages: turned the way EXIF orientation `orientation` says, at
/// most `max` px on its longer side and, with `pad` (1: Instagram's shapes, `ratio_min` to
/// `ratio_max`; 2: a square), padded with `color` (0xRRGGBB) rather than cropped.
///
/// # Safety
/// `ptr` and `len` must be a photo the caller wrote into memory from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn share(ptr: *const u8, len: usize, orientation: u32, max: u32, pad: u32, color: u32, ratio_min: f64, ratio_max: f64, quality: u8, max_pixels: u32) -> *const Out {
    let bytes = std::slice::from_raw_parts(ptr, len);
    answer(share_photo(bytes, orientation, max as usize, pad, color, (ratio_min, ratio_max), quality, max_pixels as u64))
}

#[allow(clippy::too_many_arguments)]
pub fn share_photo(bytes: &[u8], orientation: u32, max: usize, pad: u32, color: u32, ratio: (f64, f64), quality: u8, max_pixels: u64) -> Result<(Vec<u8>, usize, usize), u32> {
    let mut image = shrink_to(orient(decode(bytes, max, max_pixels, false)?, orientation), max);
    if pad != 0 {
        // Shrunk first, so the padding never makes it wider than the most.
        let (width, height) = if pad == 2 { (image.width.max(image.height), image.width.max(image.height)) } else { canvas(image.width, image.height, ratio) };
        image = shrink_to(pad_to(image, width, height, color), max);
    }
    jpeg(&image, quality)
}

/// RGBA pixels `width` × `height` as a JPEG (the review card's, drawn by resvg).
///
/// # Safety
/// `ptr` and `len` must be pixels the caller wrote into memory from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn encode(ptr: *const u8, len: usize, width: u32, height: u32, quality: u8) -> *const Out {
    let data = std::slice::from_raw_parts(ptr, len);
    let (width, height) = (width as usize, height as usize);
    answer(if data.len() == width * height * 4 { encode_rgba(data, width, height, quality) } else { Err(BROKEN) })
}

fn jpeg(image: &Image, quality: u8) -> Result<(Vec<u8>, usize, usize), u32> {
    encode_rgba(&image.data, image.width, image.height, quality)
}

fn encode_rgba(data: &[u8], width: usize, height: usize, quality: u8) -> Result<(Vec<u8>, usize, usize), u32> {
    if width == 0 || height == 0 || width > u16::MAX as usize || height > u16::MAX as usize {
        return Err(BROKEN);
    }
    let mut out = Vec::new();
    jpeg_encoder::Encoder::new(&mut out, quality).encode(data, width as u16, height as u16, jpeg_encoder::ColorType::Rgba).map_err(|_| BROKEN)?;
    Ok((out, width, height))
}

/// The photo's pixels, opaque, at least `want` px on its longer side where it has that many. With
/// `keep_small`, UNCHANGED when it's no bigger than `want` already, read from its header alone.
pub fn decode(bytes: &[u8], want: usize, max_pixels: u64, keep_small: bool) -> Result<Image, u32> {
    if bytes.len() > 3 && bytes[..3] == [0xff, 0xd8, 0xff] {
        decode_jpeg(bytes, want, max_pixels, keep_small)
    } else if bytes.len() > 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        decode_png(bytes, want, max_pixels, keep_small)
    } else {
        Err(FORMAT)
    }
}

fn decode_jpeg(bytes: &[u8], want: usize, max_pixels: u64, keep_small: bool) -> Result<Image, u32> {
    let mut decoder = jpeg_decoder::Decoder::new(Cursor::new(bytes));
    decoder.read_info().map_err(|_| BROKEN)?;
    let info = decoder.info().ok_or(BROKEN)?;
    let (width, height) = (info.width as usize, info.height as usize);
    if (width * height) as u64 > max_pixels {
        return Err(TOO_LARGE);
    }
    let long = width.max(height);
    if keep_small && long <= want {
        return Err(UNCHANGED);
    }
    let (mut w, mut h) = (width, height);
    if long > want {
        let scale = want as f64 / long as f64;
        let side = |n: usize| ((n as f64 * scale).round() as u16).max(1);
        let (sw, sh) = decoder.scale(side(width), side(height)).map_err(|_| BROKEN)?;
        (w, h) = (sw as usize, sh as usize);
    }
    let pixels = decoder.decode().map_err(|_| BROKEN)?;
    let mut data = Vec::with_capacity(w * h * 4);
    match decoder.info().ok_or(BROKEN)?.pixel_format {
        PixelFormat::L8 => pixels.iter().for_each(|&l| data.extend_from_slice(&[l, l, l, 255])),
        PixelFormat::RGB24 => pixels.chunks_exact(3).for_each(|p| data.extend_from_slice(&[p[0], p[1], p[2], 255])),
        // As Adobe writes CMYK, inverted.
        PixelFormat::CMYK32 => pixels.chunks_exact(4).for_each(|p| {
            let k = p[3] as u32;
            let c = |v: u8| (v as u32 * k / 255) as u8;
            data.extend_from_slice(&[c(p[0]), c(p[1]), c(p[2]), 255]);
        }),
        // Lossless 16-bit JPEGs: no camera or phone makes one.
        PixelFormat::L16 => return Err(BROKEN),
    }
    if data.len() != w * h * 4 {
        return Err(BROKEN);
    }
    Ok(Image { data, width: w, height: h })
}

fn decode_png(bytes: &[u8], want: usize, max_pixels: u64, keep_small: bool) -> Result<Image, u32> {
    // Room for its pixels at 16 bits a sample, and no more: a few KB can't unpack to gigabytes.
    let limits = png::Limits { bytes: (max_pixels as usize).saturating_mul(8) };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(bytes), limits);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|_| BROKEN)?;
    let (width, height) = (reader.info().width as usize, reader.info().height as usize);
    if (width * height) as u64 > max_pixels {
        return Err(TOO_LARGE);
    }
    if keep_small && width.max(height) <= want {
        return Err(UNCHANGED);
    }
    let mut buf = vec![0; reader.output_buffer_size().ok_or(BROKEN)?];
    let frame = reader.next_frame(&mut buf).map_err(|_| BROKEN)?;
    let pixels = &buf[..frame.buffer_size()];
    let mut data = Vec::with_capacity(width * height * 4);
    match frame.color_type {
        png::ColorType::Grayscale => pixels.iter().for_each(|&l| data.extend_from_slice(&[l, l, l, 255])),
        png::ColorType::GrayscaleAlpha => pixels.chunks_exact(2).for_each(|p| data.extend_from_slice(&[p[0], p[0], p[0], p[1]])),
        png::ColorType::Rgb => pixels.chunks_exact(3).for_each(|p| data.extend_from_slice(&[p[0], p[1], p[2], 255])),
        png::ColorType::Rgba => data.extend_from_slice(pixels),
        png::ColorType::Indexed => return Err(BROKEN),
    }
    if data.len() != width * height * 4 {
        return Err(BROKEN);
    }
    flatten(&mut data);
    Ok(Image { data, width, height })
}

/// See-through parts laid on white, as a JPEG has no way to keep them.
fn flatten(data: &mut [u8]) {
    for p in data.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a == 255 {
            continue;
        }
        for c in &mut p[..3] {
            *c = ((*c as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
        }
        p[3] = 255;
    }
}

/// The pixels turned as EXIF orientation `o` says: mirrored, turned or both.
pub fn orient(image: Image, o: u32) -> Image {
    if !(2..=8).contains(&o) {
        return image;
    }
    let (w, h) = (image.width, image.height);
    let turned = o >= 5;
    let ow = if turned { h } else { w };
    let mut out = vec![0; image.data.len()];
    for sy in 0..h {
        for sx in 0..w {
            let (dx, dy) = match o {
                2 => (w - 1 - sx, sy),
                3 => (w - 1 - sx, h - 1 - sy),
                4 => (sx, h - 1 - sy),
                5 => (sy, sx),
                6 => (h - 1 - sy, sx),
                7 => (h - 1 - sy, w - 1 - sx),
                _ => (sy, w - 1 - sx),
            };
            let s = (sy * w + sx) * 4;
            let d = (dy * ow + dx) * 4;
            out[d..d + 4].copy_from_slice(&image.data[s..s + 4]);
        }
    }
    Image { data: out, width: ow, height: if turned { w } else { h } }
}

/// The pixels at most `max` px on their longer side, each new pixel the average of the ones it
/// covers. The same pixels back when they're that small already.
pub fn shrink_to(image: Image, max: usize) -> Image {
    let scale = max as f64 / image.width.max(image.height) as f64;
    if scale >= 1.0 {
        return image;
    }
    let (w, h) = (image.width, image.height);
    let width = ((w as f64 * scale).round() as usize).max(1);
    let height = ((h as f64 * scale).round() as usize).max(1);
    // Where each new row or column starts and ends in the old one.
    let span = |i: usize, size: usize| {
        let from = ((i as f64 / scale).floor() as usize).min(size - 1);
        (from, (((i + 1) as f64 / scale).floor() as usize).min(size).max(from + 1))
    };
    let columns: Vec<(usize, usize)> = (0..width).map(|x| span(x, w)).collect();
    let mut out = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let (top, bottom) = span(y, h);
        for &(left, right) in &columns {
            let mut sum = [0u32; 3];
            for sy in top..bottom {
                for p in image.data[(sy * w + left) * 4..(sy * w + right) * 4].chunks_exact(4) {
                    sum[0] += p[0] as u32;
                    sum[1] += p[1] as u32;
                    sum[2] += p[2] as u32;
                }
            }
            let n = ((bottom - top) * (right - left)) as u32;
            out.extend_from_slice(&[(sum[0] / n) as u8, (sum[1] / n) as u8, (sum[2] / n) as u8, 255]);
        }
    }
    Image { data: out, width, height }
}

/// The canvas Instagram takes for a picture this shape, padding it out rather than cropping.
pub fn canvas(width: usize, height: usize, (min, max): (f64, f64)) -> (usize, usize) {
    let ratio = width as f64 / height as f64;
    if ratio < min {
        ((height as f64 * min).ceil() as usize, height)
    } else if ratio > max {
        (width, (width as f64 / max).ceil() as usize)
    } else {
        (width, height)
    }
}

/// The pixels on a canvas `width` × `height` of `color` (0xRRGGBB), in its middle.
fn pad_to(image: Image, width: usize, height: usize, color: u32) -> Image {
    if width == image.width && height == image.height {
        return image;
    }
    let fill = [(color >> 16) as u8, (color >> 8) as u8, color as u8, 255];
    let mut out = fill.repeat(width * height);
    let left = (width - image.width) / 2;
    let top = (height - image.height) / 2;
    let row = image.width * 4;
    for y in 0..image.height {
        let at = ((top + y) * width + left) * 4;
        out[at..at + row].copy_from_slice(&image.data[y * row..(y + 1) * row]);
    }
    Image { data: out, width, height }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(width: usize, height: usize) -> Vec<u8> {
        let rgb: Vec<u8> = (0..width * height).flat_map(|i| [(i % 251) as u8, 120, 200]).collect();
        let mut out = Vec::new();
        jpeg_encoder::Encoder::new(&mut out, 90).encode(&rgb, width as u16, height as u16, jpeg_encoder::ColorType::Rgb).unwrap();
        out
    }

    #[test]
    fn decodes_a_big_jpeg_at_a_fraction_of_its_size_and_shrinks_it_to_the_most() {
        let big = photo(4032, 3024);
        let image = decode(&big, 480, 40_000_000, false).unwrap();
        // 1/8 of 4032 × 3024: the smallest that's still at least 480 across.
        assert_eq!((image.width, image.height), (504, 378));
        let (jpeg, width, height) = shrink_photo(&big, 480, 78, 40_000_000, false).unwrap();
        assert_eq!((width, height), (480, 360));
        assert_eq!(&jpeg[..3], &[0xff, 0xd8, 0xff]);
    }

    #[test]
    fn leaves_a_small_one_and_refuses_too_many_pixels_or_another_format() {
        assert_eq!(shrink_photo(&photo(400, 300), 480, 78, 40_000_000, false).err(), Some(UNCHANGED));
        assert!(shrink_photo(&photo(400, 300), 480, 78, 40_000_000, true).is_ok());
        assert_eq!(shrink_photo(&photo(400, 300), 480, 78, 100_000, false).err(), Some(TOO_LARGE));
        assert_eq!(shrink_photo(b"GIF89a and more bytes than that", 480, 78, 1, false).err(), Some(FORMAT));
        assert_eq!(shrink_photo(&photo(400, 300)[..200], 100, 78, 40_000_000, false).err(), Some(BROKEN));
    }

    #[test]
    fn averages_the_pixels_it_covers() {
        let image = Image { data: [[0, 0, 0, 255], [200, 100, 50, 255]].concat().repeat(2), width: 2, height: 2 };
        let small = shrink_to(image, 1);
        assert_eq!((small.width, small.height, small.data), (1, 1, vec![100, 50, 25, 255]));
    }

    #[test]
    fn turns_and_pads() {
        let image = Image { data: [[1, 1, 1, 255], [2, 2, 2, 255]].concat(), width: 2, height: 1 };
        let turned = orient(image, 6);
        assert_eq!((turned.width, turned.height, turned.data[0], turned.data[4]), (1, 2, 1, 2));
        assert_eq!(canvas(100, 300, (0.8, 1.91)), (240, 300));
        assert_eq!(canvas(400, 100, (0.8, 1.91)), (400, 210));
        let padded = pad_to(turned, 3, 2, 0x1f4e79);
        assert_eq!(&padded.data[..4], &[0x1f, 0x4e, 0x79, 255]);
        assert_eq!(&padded.data[4..8], &[1, 1, 1, 255]);
    }
}

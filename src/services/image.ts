import { Buffer } from "node:buffer";

import { IMAGE_MAX_PIXELS } from "../lib/site-blocks.js";

// Shared server-only image downscaler. Lives in services/ (not lib/) because it
// lazy-loads the heavy image lib (Jimp) and must never reach the client bundle.
// Re-used by the newsletter image upload (cap 1200px) and the member headshot
// (cap 512px) so both shrink + re-encode identically.

/**
 * Width and height straight out of the file header, WITHOUT decoding it.
 *
 * A byte cap does not bound a decode: PNG is deflate, so a ~1 MB file can be
 * 30,000 × 30,000 pixels and Jimp allocates four bytes per pixel — 3.6 GB —
 * before anything gets a chance to refuse it. One upload could take the whole
 * site down, and the size limit reads as though it prevents that.
 *
 * Returns null when the header cannot be read, which callers treat as "not an
 * image we can use" rather than as permission to try anyway.
 */
export function readDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 8-byte signature, then IHDR, whose width and height are the first two
  // big-endian uint32s of its data — bytes 16 and 20 of the file.
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }

  // JPEG: walk the markers to the first SOFn, which carries the dimensions.
  // SOF0/1/2/3, 5-7, 9-11, 13-15 are frame headers; C4, C8 and CC are not.
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) {
        at++;
        continue;
      }
      const marker = bytes[at + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      const length = view.getUint16(at + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
      at += 2 + length;
    }
  }
  // GIF: the screen size, two little-endian uint16s after "GIF87a" / "GIF89a".
  if (bytes.length > 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }

  // WebP: a RIFF file whose first chunk carries the size, in one of three forms.
  if (bytes.length >= 30 && ascii(bytes, 0) === "RIFF" && ascii(bytes, 8) === "WEBP") {
    const chunk = ascii(bytes, 12);
    if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      const u24 = (at: number) => view.getUint16(at, true) + (bytes[at + 2]! << 16);
      return { width: u24(24) + 1, height: u24(27) + 1 };
    }
  }
  return null;
}

const ascii = (bytes: Uint8Array, at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));

/**
 * The PNG chunks that carry the PICTURE. Everything else is provenance —
 * tEXt/iTXt/zTXt comments, eXIf, pHYs, cHRM, bKGD, gAMA, iCCP — and is dropped.
 *
 * 🛑 THIS LIST IS NOT A PREFERENCE, IT IS A MATCH. Jimp's re-encode emits
 * exactly IHDR + IDAT + IEND. PLTE and tRNS are added here because without them
 * a paletted or transparent image does not render at all — they are part of the
 * pixels, not part of the provenance. So the output of the fast path below
 * strips everything the re-encode strips, and nothing more.
 */
const PNG_PIXEL_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Strip a PNG's metadata by dropping chunks, keeping the original pixel data.
 *
 * Returns null when the bytes are not a PNG this can walk with confidence — a
 * truncated file, a bad length, anything that is not a PNG at all — and the
 * caller then falls back to the full re-encode. Refusing to guess is the whole
 * safety property: the worst case for a file this does not understand is the
 * re-encode, which strips everything anyway.
 */
function stripPngMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 12) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keep: { start: number; end: number }[] = [];
  let at = 8;
  let sawIHDR = false;
  let sawIEND = false;

  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    // Chunk is length(4) + type(4) + data + crc(4). A length that runs past the
    // end of the file means this is not something to be clever with.
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return null;
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    if (at === 8 && type !== "IHDR") return null;
    if (type === "IHDR") sawIHDR = true;
    // Copied whole — length, type, data and CRC — so every CRC stays valid
    // without recomputing one.
    if (PNG_PIXEL_CHUNKS.has(type)) keep.push({ start: at, end });
    at = end;
    if (type === "IEND") {
      sawIEND = true;
      break;
    }
  }

  if (!sawIHDR || !sawIEND) return null;

  const size = 8 + keep.reduce((n, c) => n + (c.end - c.start), 0);
  // Nothing was dropped, so there is nothing to gain and no reason to copy.
  if (size === bytes.length) return bytes;

  const out = new Uint8Array(size);
  out.set(bytes.subarray(0, 8), 0);
  let write = 8;
  for (const c of keep) {
    out.set(bytes.subarray(c.start, c.end), write);
    write += c.end - c.start;
  }
  return out;
}

export type Downscaled = {
  bytes: Uint8Array;
  contentType: "image/jpeg" | "image/png";
  ext: "jpg" | "png";
  /** Dimensions AFTER the resize, so a caller storing the file can record what
   *  it actually stored rather than what was uploaded. */
  width: number;
  height: number;
};

/**
 * Re-encode an uploaded raster image to a web-ready file: never wider than
 * `maxWidth` (only shrinks, never upscales), metadata stripped by the re-encode.
 * JPEG stays JPEG (quality 82); everything else (PNG/WebP/GIF, possibly
 * transparent) → PNG. Throws if the bytes aren't a readable image — callers map
 * that to a user-facing "couldn't process that image" error.
 */
export async function downscaleImage(bytes: Uint8Array, contentType: string, maxWidth: number): Promise<Downscaled> {
  // 🛑 BEFORE THE DECODE: the pixel cap the library's pictures have, for every
  // upload that comes through here. A byte cap does not bound a decode.
  const size = readDimensions(bytes);
  if (!size || size.width * size.height > IMAGE_MAX_PIXELS) throw new Error("image unreadable or has too many pixels");
  const { Jimp } = await import("jimp"); // lazy — keeps the image lib off the hot path
  // 🛑 THE DECODE STAYS, ALWAYS. It is what proves the bytes really are a
  // readable image, and it is where the dimensions come from. Only the
  // re-ENCODE is skippable below.
  const img = await Jimp.read(Buffer.from(bytes));
  const needsResize = img.width > maxWidth;

  // A PNG that is already small enough is stored as it arrived, with its
  // metadata chunks removed. Re-encoding it would make it bigger at identical
  // dimensions, because Jimp's PNG encoder compresses worse than the one that
  // wrote the file, and these pixels need no touching.
  //
  // 🛑 IT MUST NOT BECOME "SKIP THE RE-ENCODE". Two things keep it honest:
  //   * `needsResize` is checked FIRST, so the saving only ever comes from
  //     skipping a no-op. An oversized image is still shrunk, which is what
  //     bounds what the site serves.
  //   * The metadata is still stripped, by chunk rather than by re-encode.
  //     That is not incidental tidying — this same function processes the
  //     MEMBER HEADSHOT (members-photo.ts, MAX_PHOTO_WIDTH) that appears in the
  //     public Find a therapist directory, and a photo straight off a phone
  //     carries EXIF with GPS in it. Dropping the strip would publish a
  //     therapist's location.
  //
  // Anything `stripPngMetadata` cannot walk confidently returns null and falls
  // through to the re-encode.
  if (!needsResize && contentType !== "image/jpeg") {
    const stripped = stripPngMetadata(bytes);
    if (stripped) return { bytes: stripped, contentType: "image/png", ext: "png", width: img.width, height: img.height };
  }

  if (needsResize) img.resize({ w: maxWidth });
  const { width, height } = img;
  if (contentType === "image/jpeg") {
    return { bytes: new Uint8Array(await img.getBuffer("image/jpeg", { quality: 82 })), contentType: "image/jpeg", ext: "jpg", width, height };
  }
  return { bytes: new Uint8Array(await img.getBuffer("image/png")), contentType: "image/png", ext: "png", width, height };
}

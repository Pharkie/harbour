/**
 * WHAT A FILE'S FIRST BYTES SAY IT IS — pure, so every upload checks the same
 * way. A browser's declared type is whatever the sender says; these are what the
 * bytes say, and an upload whose two answers disagree is refused.
 *
 * One copy: the Files screen (services/site-media.ts) and the public forms
 * (services/event-proposals.ts) both check against these, so "a PDF" means the
 * same thing on both.
 */

export const bytesStartWith = (b: Uint8Array, prefix: number[], offset = 0): boolean => prefix.every((v, i) => b[offset + i] === v);

/** "PK": .docx and .xlsx are zip containers. */
export const isZip = (b: Uint8Array): boolean => bytesStartWith(b, [0x50, 0x4b]);

/** The legacy Office container (.doc, .xls). */
export const isOle = (b: Uint8Array): boolean => bytesStartWith(b, [0xd0, 0xcf, 0x11, 0xe0]);

/** "%PDF-". */
export const isPdf = (b: Uint8Array): boolean => bytesStartWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]);

const isJpeg = (b: Uint8Array): boolean => bytesStartWith(b, [0xff, 0xd8, 0xff]);
const isPng = (b: Uint8Array): boolean => bytesStartWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** "RIFF" …four bytes of length… "WEBP". */
const isWebp = (b: Uint8Array): boolean => bytesStartWith(b, [0x52, 0x49, 0x46, 0x46]) && bytesStartWith(b, [0x57, 0x45, 0x42, 0x50], 8);

const BY_MIME: Record<string, (b: Uint8Array) => boolean> = {
  "application/pdf": isPdf,
  "application/msword": isOle,
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": isZip,
  "image/jpeg": isJpeg,
  "image/png": isPng,
  "image/webp": isWebp,
};

/** Do these bytes look like the declared MIME type? False for a type this file
 *  does not know, so an unlisted type is refused rather than waved through. */
export function bytesMatchMime(bytes: Uint8Array, mime: string): boolean {
  const check = BY_MIME[mime];
  return check ? check(bytes) : false;
}

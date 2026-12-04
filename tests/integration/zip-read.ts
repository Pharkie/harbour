import { inflateRawSync } from "node:zlib";

// Reading an archive back, for tests.
//
// Deliberately NOT the inverse of lib/zip.ts written by the same hand — it
// parses the CENTRAL DIRECTORY, which is how a real reader finds entries, and
// checks each entry's CRC against the decompressed bytes. If the writer and
// this agreed on a shared mistake the CRC would still catch it, because the
// checksum is computed independently over the data.
//
// lib/zip.ts is separately round-tripped through the system `unzip` binary in
// tests/unit/zip.test.ts — that is the check that the format is genuinely
// standard. This one exists so integration tests can look inside an archive
// without shelling out for every assertion.

const u16 = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number): number => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** Every entry in the archive, as raw bytes, keyed by path. */
export function unzip(zip: Uint8Array): Record<string, Uint8Array> {
  // Find the end-of-central-directory record by scanning back for its
  // signature. No archive comment is written, so it is at a fixed offset, but
  // scanning is what a real reader does.
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i--) {
    if (u32(zip, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("unzip: no end-of-central-directory record — not a zip");

  const count = u16(zip, eocd + 10);
  let at = u32(zip, eocd + 16);
  const out: Record<string, Uint8Array> = {};

  for (let n = 0; n < count; n++) {
    if (u32(zip, at) !== 0x02014b50) throw new Error(`unzip: bad central directory header at ${at}`);
    const method = u16(zip, at + 10);
    const crc = u32(zip, at + 16);
    const compressedSize = u32(zip, at + 20);
    const uncompressedSize = u32(zip, at + 24);
    const nameLen = u16(zip, at + 28);
    const extraLen = u16(zip, at + 30);
    const commentLen = u16(zip, at + 32);
    const localOffset = u32(zip, at + 42);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen));

    // The local header repeats the name and extra fields; the data follows it.
    if (u32(zip, localOffset) !== 0x04034b50) throw new Error(`unzip: bad local header for "${name}"`);
    const localNameLen = u16(zip, localOffset + 26);
    const localExtraLen = u16(zip, localOffset + 28);
    const dataAt = localOffset + 30 + localNameLen + localExtraLen;
    const stored = zip.subarray(dataAt, dataAt + compressedSize);

    const data = method === 0 ? stored : new Uint8Array(inflateRawSync(stored));
    if (data.length !== uncompressedSize) throw new Error(`unzip: "${name}" is ${data.length} bytes, header says ${uncompressedSize}`);
    // Independent integrity check — catches a writer bug the reader would
    // otherwise mirror.
    if (crc32(data) !== crc) throw new Error(`unzip: CRC mismatch for "${name}"`);

    out[name] = data;
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Text entries only, decoded as UTF-8. Binary entries are dropped. */
export function unzipToText(zip: Uint8Array): Record<string, string> {
  const dec = new TextDecoder("utf-8", { fatal: false });
  return Object.fromEntries(Object.entries(unzip(zip)).map(([k, v]) => [k, dec.decode(v)]));
}

/** Minimal RFC 4180 reader — enough for the quoted, multi-line-free cells here. */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== "");
};

import { deflateRawSync } from "node:zlib";

// The one ZIP writer, with no dependency.
//
// Written rather than installed on purpose. These archives are the Society's
// off-ramp: the files somebody opens years from now, possibly after nobody is
// maintaining Harbour, to move the membership or the journal somewhere else.
// Reaching for an npm package to build them would put a supply-chain dependency
// inside the one feature whose entire purpose is surviving without maintenance
// — and ZIP is a small well-specified format that has not changed since 1993.
//
// `ZipWriter` emits through a write callback as it goes: local header, then the
// file's bytes, then on to the next. Peak memory is ONE FILE plus the central
// directory (about 80 bytes per entry), so the journal archive (about 626 MB
// across 4,400 galleys) is written to disk without ever being held. `makeZip`
// is the same writer collecting into memory, for the small exports.
//
// Scope, honestly: this writes a "stored or deflated" ZIP with a 32-bit central
// directory. It does NOT do ZIP64, encryption, data descriptors, or multi-disk
// archives. The guard is `MAX_TOTAL_BYTES` below, which refuses rather than
// emitting a corrupt archive.
//
// Verified by round-tripping through the system `unzip`, not by reading the
// spec twice: tests/unit/zip.test.ts writes an archive, shells out to the real
// binary, and compares what comes back.
//
// Reference: PKWARE APPNOTE.TXT, sections 4.3.7 (local file header), 4.3.12
// (central directory header) and 4.3.16 (end of central directory record).

export type ZipEntry = { path: string; data: string | Uint8Array };

/** ZIP32 tops out at 4 GB; refuse well before, where the format is still sane. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/**
 * Extensions whose bytes are already compressed, stored outright: running
 * deflate over 626 MB of PDFs costs minutes of CPU and saves essentially
 * nothing. Everything else is deflated, and kept deflated only if it came out
 * smaller.
 */
const ALREADY_COMPRESSED = /\.(pdf|jpe?g|png|gif|webp|zip|gz|tgz|docx|xlsx|pptx|mp[34]|m4a|mov)$/i;

/** CRC-32, table-driven. The one piece of ZIP that silently ruins an archive. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * MS-DOS date/time, which is what ZIP stores — 2-second resolution, epoch 1980.
 *
 * Taken in UTC deliberately. The alternative is the server's local timezone,
 * which would make the same export produce different bytes depending on where
 * it ran, and timestamps that drift by an hour twice a year.
 */
export function dosDateTime(d: Date): { date: number; time: number } {
  const year = Math.max(1980, d.getUTCFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
  };
}

/**
 * The path rules: forward slashes, no leading slash, printable ASCII, non-empty.
 *
 * 🛑 The ASCII rule is a real-world constraint, not fussiness. The UTF-8 filename
 * flag (bit 11) is set correctly and modern readers honour it — Python's zipfile
 * returns "members-ünïcode.csv" intact. But the `unzip` shipped with macOS is
 * Info-ZIP 6.00 from 2009: it ignores the flag, reads the name as CP437 and then
 * FAILS TO EXTRACT with "Illegal byte sequence". Found by running the round-trip
 * test against the real binary.
 *
 * FILE CONTENT is unaffected and stays fully UTF-8. Only the entry PATH is
 * restricted — transliterate before you get here (lib/journal-archive.ts does).
 */
export function normaliseZipPath(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean) throw new Error("zip: entry with an empty path");
  if (/[^\x20-\x7e]/.test(clean)) {
    throw new Error(`zip: entry path must be printable ASCII (macOS unzip cannot extract others): "${clean}"`);
  }
  return clean;
}

const u16 = (n: number): Uint8Array => new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
const u32 = (n: number): Uint8Array => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** One entry's central-directory record, held until `finish()`. */
type CentralEntry = { nameBytes: Uint8Array; method: number; crc: number; compressedSize: number; rawSize: number; offset: number };

export type ZipWriterStats = { entries: number; bytes: number; rawBytes: number };

/**
 * Write a ZIP incrementally through `sink`, which is called in order with each
 * chunk and must not reorder or drop any: a file handle's `write` is the
 * intended shape. `at` stamps every entry, so an export is deterministic for its
 * own timestamp.
 */
export class ZipWriter {
  private readonly central: CentralEntry[] = [];
  private readonly seen = new Set<string>();
  private offset = 0;
  private rawTotal = 0;
  private finished = false;
  private readonly date: number;
  private readonly time: number;

  constructor(
    private readonly sink: (chunk: Uint8Array) => void | Promise<void>,
    at: Date = new Date(),
  ) {
    const stamp = dosDateTime(at);
    this.date = stamp.date;
    this.time = stamp.time;
  }

  /**
   * Add one file. `data` is the complete contents — this writer does not stream
   * WITHIN a file, because it needs the CRC and the size before it can write the
   * local header, and avoiding that would mean data descriptors, which older
   * readers handle inconsistently. Every galley is a few megabytes at most.
   */
  async add(path: string, data: string | Uint8Array): Promise<void> {
    if (this.finished) throw new Error("zip: add() after finish()");
    const clean = normaliseZipPath(path);
    if (this.seen.has(clean)) throw new Error(`zip: duplicate entry "${clean}"`);
    this.seen.add(clean);

    const raw = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.rawTotal += raw.length;
    if (this.rawTotal > MAX_TOTAL_BYTES) {
      throw new Error(`zip: archive exceeds ${Math.floor(MAX_TOTAL_BYTES / 1024 / 1024)} MB, which is past what this ZIP32 writer can address (no ZIP64 here)`);
    }

    const deflated = ALREADY_COMPRESSED.test(clean) ? null : deflateRawSync(raw);
    const useDeflate = deflated !== null && deflated.length < raw.length;
    const payload = useDeflate ? new Uint8Array(deflated) : raw;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;

    const nameBytes = new TextEncoder().encode(clean);
    const crc = crc32(raw);
    const offset = this.offset;

    const header = concat([
      u32(SIG_LOCAL),
      u16(20), // version needed: 2.0, deflate
      u16(0x0800), // bit 11: the filename is UTF-8 (true for ASCII too)
      u16(method),
      u16(this.time),
      u16(this.date),
      u32(crc),
      u32(payload.length),
      u32(raw.length),
      u16(nameBytes.length),
      u16(0), // no extra field
      nameBytes,
    ]);
    await this.sink(header);
    await this.sink(payload);
    this.offset += header.length + payload.length;

    this.central.push({ nameBytes, method, crc, compressedSize: payload.length, rawSize: raw.length, offset });
  }

  /** Write the central directory and the end record. The archive is not readable
   *  until this has run — a truncated ZIP has no index at all. */
  async finish(): Promise<ZipWriterStats> {
    if (this.finished) throw new Error("zip: finish() called twice");
    this.finished = true;

    const start = this.offset;
    for (const e of this.central) {
      await this.sink(
        concat([
          u32(SIG_CENTRAL),
          u16(20), // version made by
          u16(20), // version needed
          u16(0x0800),
          u16(e.method),
          u16(this.time),
          u16(this.date),
          u32(e.crc),
          u32(e.compressedSize),
          u32(e.rawSize),
          u16(e.nameBytes.length),
          u16(0), // extra
          u16(0), // comment
          u16(0), // disk number
          u16(0), // internal attrs
          u32(0), // external attrs
          u32(e.offset),
          e.nameBytes,
        ]),
      );
      this.offset += 46 + e.nameBytes.length;
    }

    const centralSize = this.offset - start;
    await this.sink(
      concat([
        u32(SIG_EOCD),
        u16(0), // this disk
        u16(0), // disk with the central directory
        u16(this.central.length),
        u16(this.central.length),
        u32(centralSize),
        u32(start),
        u16(0), // no comment
      ]),
    );
    this.offset += 22;

    return { entries: this.central.length, bytes: this.offset, rawBytes: this.rawTotal };
  }
}

/** A whole archive in memory, for the exports small enough to build in a request. */
export async function makeZip(entries: ZipEntry[], at: Date = new Date()): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const zip = new ZipWriter((chunk) => void parts.push(chunk), at);
  for (const e of entries) await zip.add(e.path, e.data);
  await zip.finish();
  return concat(parts);
}

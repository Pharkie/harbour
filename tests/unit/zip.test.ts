import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { crc32, makeZip, ZipWriter } from "../../src/lib/zip.js";

// 🛑 THE POINT OF THIS FILE: the archive is read by tools that are not this code.
//
// A hand-written ZIP that only its own reader can open is worse than no ZIP at
// all — it fails years later, in someone else's hands, with no one left to fix
// it. So the assertions below do not re-parse my own bytes. They shell out to
// the system `unzip`, which is the same implementation a successor will use, and
// compare what comes back out. One side of every assertion is the real tool.
//
// If `unzip` is missing the round-trip tests skip rather than pass — a green
// suite that silently stopped checking the only thing that matters would be the
// exact failure this guards against.

const haveUnzip = (() => {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "harbour-zip-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Write the archive, extract it with the real binary, read the files back. */
async function roundTrip(entries: { path: string; data: string | Uint8Array }[]): Promise<Record<string, Buffer>> {
  const dir = scratch();
  const zipPath = join(dir, "a.zip");
  writeFileSync(zipPath, await makeZip(entries, new Date("2026-08-17T12:00:00Z")));
  const outDir = join(dir, "out");
  // -qq quiet, -d target. Throws on a corrupt archive, which is a test failure.
  execFileSync("unzip", ["-qq", zipPath, "-d", outDir]);
  const out: Record<string, Buffer> = {};
  for (const e of entries) out[e.path] = readFileSync(join(outDir, e.path));
  return out;
}

describe("crc32", () => {
  it("matches the known check value for the ZIP/PNG polynomial", async () => {
    // "123456789" → 0xCBF43926 is the standard CRC-32 check value, quoted in
    // every reference implementation. Not a number this code produced.
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });
});

describe.skipIf(!haveUnzip)("archives the real unzip can read", () => {
  it("round-trips text through deflate", async () => {
    // Long and repetitive, so it definitely takes the deflate path.
    const csv = "Member ID,First name,Last name\n" + Array.from({ length: 500 }, (_, i) => `id-${i},Jane,Smith`).join("\n");
    const out = await roundTrip([{ path: "members.csv", data: csv }]);
    expect(out["members.csv"]!.toString("utf8")).toBe(csv);
  });

  it("round-trips tiny files, which take the stored path", async () => {
    // Deflate makes very short input BIGGER, so this exercises METHOD_STORE.
    const out = await roundTrip([{ path: "a.txt", data: "hi" }]);
    expect(out["a.txt"]!.toString("utf8")).toBe("hi");
  });

  it("keeps nested paths and reports them as a directory tree", async () => {
    const out = await roundTrip([
      { path: "README.md", data: "# Harbour" },
      { path: "data/payments.csv", data: "a,b\n1,2\n" },
      { path: "confidential/notes.csv", data: "note\nx\n" },
      { path: "reference/tables/members.ndjson", data: '{"id":1}\n' },
    ]);
    expect(out["data/payments.csv"]!.toString("utf8")).toBe("a,b\n1,2\n");
    expect(out["confidential/notes.csv"]!.toString("utf8")).toBe("note\nx\n");
    expect(out["reference/tables/members.ndjson"]!.toString("utf8")).toBe('{"id":1}\n');
  });

  it("preserves non-ASCII CONTENT exactly — names and towns are not ASCII", async () => {
    // The case that actually matters: a member in Zürich, a surname like
    // Ó Súilleabháin, an abstract with typographic quotes. Byte-for-byte
    // through the real extractor, not through a re-read of my own buffer.
    const body = "Name,Town\nRezgar Mohammadi,Zürich\nÓ Súilleabháin,Kraków\n“quoted” — dashed\n";
    const out = await roundTrip([{ path: "data/members.csv", data: body }]);
    expect(out["data/members.csv"]!.toString("utf8")).toBe(body);
  });

  it("round-trips binary bytes without mangling them", async () => {
    const bytes = new Uint8Array(1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 256;
    const out = await roundTrip([{ path: "blob.bin", data: bytes }]);
    expect(new Uint8Array(out["blob.bin"]!)).toEqual(bytes);
  });

  it("passes unzip's own integrity test", async () => {
    const dir = scratch();
    const zipPath = join(dir, "t.zip");
    writeFileSync(zipPath, await makeZip([{ path: "members.csv", data: "a,b\n1,2\n" }, { path: "data/x.csv", data: "y\n".repeat(400) }]));
    // -t is unzip's CRC check across every entry. It exits non-zero on a bad
    // archive, which execFileSync turns into a thrown error.
    const report = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
    expect(report).toMatch(/No errors detected in compressed data/);
  });

  it("lists exactly the entries it was given, and no directory stubs", async () => {
    const dir = scratch();
    const zipPath = join(dir, "l.zip");
    writeFileSync(zipPath, await makeZip([{ path: "README.md", data: "x" }, { path: "data/a.csv", data: "y" }]));
    const names = execFileSync("zipinfo", ["-1", zipPath], { encoding: "utf8" }).trim().split("\n");
    expect(names.sort()).toEqual(["README.md", "data/a.csv"]);
  });
});

describe("the streaming writer", () => {
  it("writes the same archive through a sink, and stores already-compressed files", async () => {
    const at = new Date("2026-08-17T12:00:00Z");
    const pdf = new TextEncoder().encode("%PDF-1.4 " + "x".repeat(4000));
    const parts: Uint8Array[] = [];
    const zip = new ZipWriter((c) => void parts.push(c), at);
    await zip.add("a.pdf", pdf);
    const stats = await zip.finish();
    const bytes = Buffer.concat(parts);
    expect(new Uint8Array(bytes)).toEqual(await makeZip([{ path: "a.pdf", data: pdf }], at));
    // Stored: the whole PDF is in the archive uncompressed.
    expect(stats.bytes).toBeGreaterThan(pdf.length);
  });
});

describe("refusals", () => {
  it("rejects a duplicate path rather than writing an ambiguous archive", async () => {
    // Some readers take the first entry, some the last. Either way the archive's
    // contents would depend on the tool, which is not a thing to ship.
    await expect(makeZip([{ path: "a.csv", data: "1" }, { path: "a.csv", data: "2" }])).rejects.toThrow(/duplicate/i);
    // Normalisation means these two collide too.
    await expect(makeZip([{ path: "a.csv", data: "1" }, { path: "/a.csv", data: "2" }])).rejects.toThrow(/duplicate/i);
  });

  it("rejects an empty path", async () => {
    await expect(makeZip([{ path: "/", data: "1" }])).rejects.toThrow(/empty path/i);
  });

  it("rejects a non-ASCII entry path, because macOS unzip cannot extract one", async () => {
    // Not theoretical: the real `unzip` (Info-ZIP 6.00, 2009 — still what macOS
    // ships) refuses an accented filename with "Illegal byte sequence". The
    // archive is correct — Python's zipfile reads the name intact and the CRC
    // passes — but an archive a successor cannot open on a Mac is not an
    // off-ramp. So the writer refuses up front rather than producing one.
    await expect(makeZip([{ path: "data/members-ünïcode.csv", data: "x" }])).rejects.toThrow(/printable ASCII/i);
    await expect(makeZip([{ path: "data/Zürich.csv", data: "x" }])).rejects.toThrow(/printable ASCII/i);
    // ASCII paths carrying UTF-8 content are the supported combination.
    await expect(makeZip([{ path: "data/members.csv", data: "Zürich" }])).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe("determinism", () => {
  it("gives identical bytes for identical input and timestamp", async () => {
    // The timestamp is passed in rather than read from the clock, so an export
    // is reproducible and two runs can be diffed.
    const at = new Date("2026-08-17T12:00:00Z");
    const entries = [{ path: "a.csv", data: "x,y\n1,2\n" }];
    expect(await makeZip(entries, at)).toEqual(await makeZip(entries, at));
  });
});

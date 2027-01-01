import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "harbour-stream-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PIECE = 128 * 1024;
const made = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 9)) & 255);
const sum = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** R2's side: one file, its version, what it is asked for, and how it misbehaves. */
const r2 = { file: new Uint8Array(0) as Uint8Array<ArrayBuffer>, version: '"1"', asked: [] as number[], open: 0, away: 0, answer: (_from: number): "well" | "500" | "404" | "stall" | "stall part way" | "short" => "well" };

const fakeR2 = (async (request: Request, init?: RequestInit) => {
  const signal = init?.signal ?? request.signal;
  const [, a, b] = /bytes=(\d+)-(\d+)/.exec(request.headers.get("range") ?? "")!;
  const from = Number(a);
  const to = Math.min(Number(b) + 1, r2.file.byteLength);
  signal.throwIfAborted();
  r2.asked.push(from);
  if (r2.away) await new Promise((r) => setTimeout(r, r2.away));
  const how = r2.answer(from);
  const aborted = () => new Promise<never>((_, no) => (signal.aborted ? no(signal.reason) : signal.addEventListener("abort", () => no(signal.reason))));
  if (how === "stall") {
    r2.open++;
    return aborted().finally(() => r2.open--);
  }
  if (how !== "well" && how !== "short" && how !== "stall part way") return new Response("", { status: Number(how) });
  const match = request.headers.get("if-match");
  if (match && match !== r2.version) return new Response("", { status: 412 });
  if (from >= r2.file.byteLength) return new Response("", { status: 416 });
  const bytes = r2.file.slice(from, how === "short" ? to - 1 : to);
  const body = how === "stall part way"
    ? new ReadableStream({
        start(c) {
          r2.open++;
          c.enqueue(bytes.slice(0, 10));
          void aborted().catch((e: unknown) => (r2.open--, c.error(e)));
        },
      })
    : bytes;
  return new Response(body, { status: 206, headers: { etag: r2.version, "content-range": `bytes ${from}-${to - 1}/${r2.file.byteLength}` } });
}) as unknown as typeof fetch;

async function storage(where: "r2" | "disk") {
  vi.resetModules();
  vi.stubEnv("STORAGE_DIR", dir);
  for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) vi.stubEnv(name, where === "r2" ? "0".repeat(32) : "");
  return import("../../src/services/storage.js");
}
const put = (bytes: Uint8Array<ArrayBuffer>) => (writeFileSync(join(dir, "f"), bytes), (r2.file = bytes));
const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
  Object.assign(r2, { version: '"1"', asked: [], open: 0, away: 0, answer: () => "well" });
  vi.stubGlobal("fetch", fakeR2);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(["r2", "disk"] as const)("a file sent a piece at a time, from %s", (where) => {
  it.each([0, 1, PIECE - 1, PIECE, PIECE + 1, 11 * PIECE + 7])("sends every byte of %i, whole and in order, with its size", async (size) => {
    const file = put(made(size));
    const sent = (await (await storage(where)).streamObject("f"))!;
    expect(sent.size).toBe(size);
    expect(sum(await new Response(sent.body).bytes())).toBe(sum(file));
  });

  it.each([[0, 1], [0, PIECE + 5], [1, 2], [PIECE - 1, 3 * PIECE + 1], [4 * PIECE, 5 * PIECE + 9], [5 * PIECE + 8, 5 * PIECE + 9]])("sends the part from %i to %i, and nothing more", async (from, to) => {
    const file = put(made(5 * PIECE + 9));
    const sent = (await (await storage(where)).streamObject("f", () => [from, to]))!;
    expect(sent.size).toBe(file.byteLength);
    expect(sum(await new Response(sent.body).bytes())).toBe(sum(file.slice(from, to)));
  });

  it("says a missing file is missing before any answer starts", async () => {
    r2.answer = () => "404";
    expect(await (await storage(where)).streamObject("nope")).toBeNull();
  });

  it("ends in an error when the file is replaced part way, by one of the same size too", async () => {
    put(made(5 * PIECE));
    const reader = (await (await storage(where)).streamObject("f"))!.body.getReader();
    await reader.read();
    await settle();
    put(made(5 * PIECE).reverse());
    r2.version = '"2"';
    await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow("could not be read past");
  });
});

describe("a file sent a piece at a time from R2", () => {
  const start = async (pieces: number) => {
    put(made(pieces * PIECE));
    return (await (await storage("r2")).streamObject("f"))!;
  };

  it("asks for nothing past the next piece until the reader takes one, and holds no connection", async () => {
    const reader = (await start(20)).body.getReader();
    await settle();
    expect(r2.asked).toEqual([0]);
    await reader.read();
    await settle();
    expect([r2.asked, r2.open]).toEqual([[0, PIECE], 0]);
    await settle();
    await reader.read();
    await settle();
    expect(r2.asked).toEqual([0, PIECE, 2 * PIECE]);
  });

  /** Readers who took pieces faster than R2 gave them, then stopped. */
  const ranAhead = async (streamObject: Awaited<ReturnType<typeof storage>>["streamObject"], readers: number) => {
    r2.away = 20;
    const all = await Promise.all(Array.from({ length: readers }, async () => (await streamObject("f"))!.body.getReader()));
    await Promise.all(all.map(async (r) => { for (let i = 0; i < 6; i++) await r.read(); }));
    await new Promise((r) => setTimeout(r, 60));
    return all;
  };

  it("reads further ahead for a reader who is waiting, less again once they slow down", async () => {
    const { streamObject } = await (put(made(60 * PIECE)), storage("r2"));
    const [reader] = await ranAhead(streamObject, 1);
    const ahead = () => r2.asked.length - read;
    let read = 6;
    expect(ahead()).toBe(16);
    for (; read < 30; read++) { await reader!.read(); await new Promise((r) => setTimeout(r, 30)); }
    expect(ahead()).toBe(1);
  });

  it("keeps a fast reader fast beside eight who ran ahead and stopped", async () => {
    const { streamObject } = await (put(made(60 * PIECE)), storage("r2"));
    const stopped = await ranAhead(streamObject, 8);
    expect(r2.asked.length - 8 * 6).toBe(8 * 16);
    r2.asked = [];
    const reader = (await streamObject("f"))!.body.getReader();
    for (let i = 0; i < 10; i++) await reader.read();
    await settle();
    expect(r2.asked.length).toBe(10 + 4);
    // Given back when they leave.
    await Promise.all(stopped.map((r) => r.cancel()));
    for (let i = 0; i < 15; i++) await reader.read();
    await settle();
    expect(r2.asked.length).toBeGreaterThan(25 + 4);
  });

  it("stops asking, and lets its connection go, when the reader leaves", async () => {
    const reader = (await start(20)).body.getReader();
    r2.answer = () => "stall";
    await reader.read();
    await settle();
    expect(r2.open).toBe(1);
    await reader.cancel();
    await settle();
    expect([r2.open, r2.asked.length]).toEqual([0, 2]);
  });

  it.each(["500", "short"] as const)("tries a piece again that comes back %s, and sends the file whole", async (how) => {
    const sent = await start(4);
    let bad = 1;
    r2.answer = (from) => (from === PIECE && bad-- > 0 ? how : "well");
    expect(sum(await new Response(sent.body).bytes())).toBe(sum(r2.file));
  });

  it.each(["stall", "stall part way", "500"] as const)("gives up on a piece that does not come (%s), and frees its connection", async (how) => {
    const sent = await start(4);
    r2.answer = (from) => (from === PIECE ? how : "well");
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      setTimeout(() => c.abort(new Error("late")), 20);
      return c.signal;
    });
    await expect(new Response(sent.body).bytes()).rejects.toThrow();
    expect(r2.open).toBe(0);
  });

  it("gives each piece its own time, so a slow reader meets no deadline", async () => {
    const sent = await start(6);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await new Response(sent.body).bytes();
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual(Array(5).fill(30_000));
  });
});

// Whoever sends a stored file to a browser sends it this way.
it("leaves no page route that reads a stored file whole", async () => {
  const { globSync } = await import("node:fs");
  const whole = globSync("src/pages/**/*.ts").filter((f) => /\bgetObject\(/.test(readFileSync(f, "utf8")));
  expect(whole).toEqual([]);
});

import { mkdir, open, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, normalize, relative, sep } from "node:path";

import { AwsClient } from "aws4fetch";

import { env } from "../lib/env.js";

// Object storage for journal galleys (PDF/JATS/HTML) and future uploads. Uses
// Cloudflare R2 (S3-compatible, via aws4fetch SigV4) when configured; otherwise
// a local volume so it works on the box today. Same dormant-until-keys shape as
// the other integrations — but the local fallback means it's never truly dormant.

const R2_ACCOUNT = env("R2_ACCOUNT_ID");
const R2_KEY = env("R2_ACCESS_KEY_ID");
const R2_SECRET = env("R2_SECRET_ACCESS_KEY");
const R2_BUCKET = env("R2_BUCKET") ?? "harbour-journal";
/**
 * Cloudflare's jurisdictional restriction — "eu", "fedramp", or unset for the
 * default. It GUARANTEES where objects are stored, which a location hint does
 * not, and it is what makes an R2 bucket usable for personal data.
 *
 * 🛑 It changes the S3 endpoint hostname, and it CANNOT BE CHANGED after the
 * bucket is created: a hostname built without it leaves an EU bucket
 * unreachable, and the only fix then is a second bucket and a second migration.
 */
const R2_JURISDICTION = env("R2_JURISDICTION")?.trim().toLowerCase();
const LOCAL_DIR = env("STORAGE_DIR") ?? "/data/uploads";

export const isR2Configured = (): boolean => Boolean(R2_ACCOUNT && R2_KEY && R2_SECRET);
export const storageBackend = (): "r2" | "local" => (isR2Configured() ? "r2" : "local");

// A call to R2 that never answers would hold its caller for ever. A transfer is
// given long enough for the largest upload; a delete or a page of a listing
// moves no file, so less.
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 30_000;

let _client: AwsClient | null = null;
function r2(): AwsClient {
  if (!_client) _client = new AwsClient({ accessKeyId: R2_KEY!, secretAccessKey: R2_SECRET!, region: "auto", service: "s3" });
  return _client;
}
// e.g. https://<account>.eu.r2.cloudflarestorage.com/<bucket>/<key>
const r2host = () => `${R2_ACCOUNT}.${R2_JURISDICTION ? `${R2_JURISDICTION}.` : ""}r2.cloudflarestorage.com`;
const r2url = (key: string) => `https://${r2host()}/${R2_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;

/**
 * A Cloudflare account id is 32 hex characters. Worth checking, because the
 * neighbouring fields on the same screen are not: an API token value pasted
 * into `R2_ACCOUNT_ID` shows only as "unknown certificate verification error"
 * from a hostname that cannot exist.
 */
export const isAccountIdShaped = (v: string | undefined): boolean => /^[0-9a-f]{32}$/i.test(v ?? "");

/**
 * What the doctor prints, so "which bucket, where" is checkable on the box.
 *
 * 🛑 Returns the host ONLY when the account id looks like one. Anything else is
 * reported as malformed and never echoed: whatever has been pasted into that
 * field is more likely to be a secret than an account id, and printing it puts
 * it in a terminal, a scrollback and — the way this project works — an agent
 * transcript. That is exactly how it happened.
 */
export const r2Target = (): string | null => {
  if (!isR2Configured()) return null;
  if (!isAccountIdShaped(R2_ACCOUNT)) return null;
  return `${r2host()}/${R2_BUCKET}`;
};

// Keys are generated server-side (journal/<uuid>/<format>.<ext>); guard anyway.
// Separator included: a bare startsWith would pass "../uploads-evil/x", which
// normalizes to a SIBLING of the uploads directory that shares its prefix.
const localPath = (key: string) => {
  const root = normalize(LOCAL_DIR);
  const p = normalize(join(root, key));
  if (p !== root && !p.startsWith(root + sep)) throw new Error("bad key");
  return p;
};

/**
 * 🛑 THE ONE CHOKE POINT FOR A LIVE JOURNAL GALLEY'S BYTES. Every write and
 * delete of a storage key passes through putObject / deleteObject, and a revision
 * that recorded a format as `unchanged` holds no copy of it: its bytes ARE the
 * live file. So before a live `journal/<articleId>/<pdf.pdf|jats.xml|html.html>`
 * is overwritten with different bytes or deleted, services/article-revisions.ts
 * copies the live bytes into the revision that relies on them. A refusal stops
 * the write. Superseded copies live under `.../superseded/...` and never match.
 */
const LIVE_GALLEY_KEY = /^journal\/[0-9a-f-]{36}\/(?:pdf\.pdf|jats\.xml|html\.html)$/;
async function keepRevisionBytes(key: string, incoming: Uint8Array | null): Promise<boolean> {
  if (!LIVE_GALLEY_KEY.test(key)) return true;
  const { preserveBeforeChange } = await import("./article-revisions.js");
  return preserveBeforeChange(key, incoming);
}

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<boolean> {
  return (await put(false, key, body, contentType)) === "stored";
}

/** `refused`: nothing was stored. `unclear`: it may have been, or may yet be. */
export type PutResult = "stored" | "refused" | "unclear";

/**
 * `putObject` for a caller about to act on a failure, which has to know whether
 * the bytes can still land. Sent once: after a retry, a refusal would say
 * nothing about the try before it.
 */
export async function putObjectOnce(key: string, body: Uint8Array, contentType: string): Promise<PutResult> {
  return put(true, key, body, contentType);
}

async function put(once: boolean, key: string, body: Uint8Array, contentType: string): Promise<PutResult> {
  if (!(await keepRevisionBytes(key, body))) return "refused";
  if (isR2Configured()) {
    // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is one at runtime.
    const init = { method: "PUT", body: body as unknown as BodyInit, headers: { "content-type": contentType }, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) };
    const res = await (once ? fetchUnkept(r2url(key), init) : r2().fetch(r2url(key), init)).catch((e: unknown) => {
      console.error(`[storage] R2 did not take ${key}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    if (res?.ok) return "stored";
    // 408 is storage giving up waiting; 409 and 429 can answer a second send
    // while the first is still being saved. None of them says no.
    return res && res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status) ? "refused" : "unclear";
  }
  const p = localPath(key);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, body);
  return "stored";
}

/**
 * One request, no more. The client's own `fetch` retries, and Bun's `fetch`
 * sends a PUT again by itself when a reused connection closes before any reply,
 * so this signs first and asks for a connection that is not kept.
 */
async function fetchUnkept(url: string, init: RequestInit): Promise<Response> {
  const signed = await r2().sign(url, init);
  return fetch(signed.url, { method: signed.method, headers: signed.headers, body: init.body, signal: init.signal, keepalive: false });
}

/**
 * Every key under a folder (`members/<id>/`), in R2 and in the files on disk:
 * what an erasure sweeps, for a file no row names. Throws when it cannot look.
 */
export async function listKeys(folder: string): Promise<string[]> {
  const keys = new Set(isR2Configured() ? (await listObjects(folder)).map((o) => o.key) : []);
  const onDisk = await readdir(localPath(folder), { recursive: true, withFileTypes: true }).catch((e: unknown) => {
    if ((e as { code?: string }).code === "ENOENT") return [];
    throw e;
  });
  for (const f of onDisk) if (f.isFile()) keys.add(relative(normalize(LOCAL_DIR), join(f.parentPath, f.name)).split(sep).join("/"));
  return [...keys];
}

/**
 * A read that tells "not there" from "could not be read". `getObject` folds both
 * into null, which is right for a page and wrong for a caller about to destroy
 * the only other copy: a 403, a 5xx or a dropped connection is not an absence.
 */
export type ObjectRead = { status: "ok"; bytes: Uint8Array } | { status: "absent" } | { status: "unreadable" };
export async function readObject(key: string): Promise<ObjectRead> {
  if (isR2Configured()) {
    const res = await r2()
      .fetch(r2url(key), { method: "GET", signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) })
      .catch(() => null);
    if (!res) return { status: "unreadable" };
    if (res.status === 404) return { status: "absent" };
    if (!res.ok) return { status: "unreadable" };
    // The deadline covers the body too.
    const body = await res.arrayBuffer().catch(() => null);
    return body ? { status: "ok", bytes: new Uint8Array(body) } : { status: "unreadable" };
  }
  try {
    return { status: "ok", bytes: new Uint8Array(await readFile(localPath(key))) };
  } catch (e) {
    return { status: (e as { code?: string }).code === "ENOENT" ? "absent" : "unreadable" };
  }
}

export async function getObject(key: string): Promise<Uint8Array | null> {
  const r = await readObject(key);
  return r.status === "ok" ? r.bytes : null;
}

/** How much of a file is read at a time. */
export const PIECE_BYTES = 128 * 1024;
/**
 * A reader quicker than R2 gets up to this many ahead, and one who slows down fewer
 * again. Past `ALL_AHEAD` in the whole app each still gets `ALWAYS_AHEAD`: a few who
 * ran ahead and stopped must not make everybody else slow.
 */
const MOST_AHEAD = 16;
const ALWAYS_AHEAD = 4;
const ALL_AHEAD = 128;
let allAhead = 0;
const PIECE_TIMEOUT_MS = 30_000;

type Piece = { bytes: Uint8Array<ArrayBuffer>; size: number; version: string };

/** The piece that starts at `from`, whole, or null; of the file's `version` only, when one is given. */
async function readPiece(key: string, from: number, version: string | null, gone?: AbortSignal): Promise<Piece | null> {
  const whole = (piece: Piece) => (piece.bytes.byteLength === Math.max(0, Math.min(PIECE_BYTES, piece.size - from)) ? piece : null);
  if (!isR2Configured()) {
    const file = await open(localPath(key)).catch(() => null);
    if (!file) return null;
    try {
      const { size, mtimeMs } = await file.stat();
      const bytes = new Uint8Array(Math.max(0, Math.min(PIECE_BYTES, size - from)));
      const { bytesRead } = await file.read(bytes, 0, bytes.byteLength, from);
      const now = `${size}-${mtimeMs}`;
      return version && version !== now ? null : whole({ bytes: bytes.subarray(0, bytesRead), size, version: now });
    } catch {
      return null;
    } finally {
      await file.close();
    }
  }
  const deadline = AbortSignal.timeout(PIECE_TIMEOUT_MS);
  const res = await r2()
    .fetch(r2url(key), {
      headers: { range: `bytes=${from}-${from + PIECE_BYTES - 1}`, ...(version ? { "if-match": version } : {}) },
      signal: gone ? AbortSignal.any([deadline, gone]) : deadline,
    })
    .catch(() => null);
  if (!res) return null;
  const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
  if (res.status === 206 && Number(range?.[1]) === from) {
    // The deadline covers the body too.
    const body = await res.arrayBuffer().catch(() => null);
    return body && whole({ bytes: new Uint8Array(body), size: Number(range![2]), version: res.headers.get("etag") ?? "" });
  }
  await res.body?.cancel().catch(() => {});
  // An empty file has no first byte to ask for.
  return res.status === 416 && from === 0 ? { bytes: new Uint8Array(0), size: 0, version: "" } : null;
}

export type FileStream = { size: number; body: ReadableStream<Uint8Array<ArrayBuffer>> };

/**
 * A file to send to a browser, a piece at a time as the reader takes it (the wait
 * is in scripts/lib/wait-for-the-reader.mjs), so a slow one keeps no connection
 * to R2 open, and a quick one never waits long. Everything that needs the whole
 * file uses `getObject`. `part` names the bytes to send, [from, to), once
 * the size is known; `size` is always the whole file's.
 *
 * The first piece is read here, so null, a file that is missing or cannot be
 * read, is known before any answer starts. Later trouble, or a file replaced
 * part way, is an error in the body. 🛑 Send `size` as the Content-Length: it is
 * how the browser knows that answer from a whole one (for a part, its own length).
 */
export async function streamObject(key: string, part = (size: number): [number, number] => [0, size]): Promise<FileStream | null> {
  const first = await readPiece(key, 0, null);
  if (!first) return null;
  const { size, version } = first;
  const [from, to] = part(size);
  const gone = new AbortController();
  const piece = async (at: number) => {
    // Once more for a dropped connection; aws4fetch itself tries a 5xx again until the deadline.
    for (let tries = 0; tries < 2 && !gone.signal.aborted; tries++) {
      const read = await readPiece(key, at, version, gone.signal);
      if (read) return read.bytes;
    }
    return null;
  };
  const coming: { bytes: Promise<Uint8Array<ArrayBuffer> | null>; here: boolean }[] = [];
  const ask = () => {
    const next = { bytes: piece(asked), here: false };
    asked += PIECE_BYTES;
    void next.bytes.then(() => (next.here = true));
    coming.push(next);
    allAhead++;
  };
  const stop = () => {
    allAhead -= coming.splice(0).length;
    gone.abort();
  };
  let opening: Uint8Array<ArrayBuffer> | null = from === 0 ? first.bytes : null;
  let asked = from + (opening?.byteLength ?? 0);
  let sent = from;
  let most = 1;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (!opening && !coming.length) ask();
      let bytes = opening;
      opening = null; // not kept while the rest is read
      const next = coming.shift();
      if (next) {
        allAhead--;
        most = next.here ? Math.max(1, most - 1) : Math.min(most * 2, MOST_AHEAD);
        bytes = await next.bytes;
        if (gone.signal.aborted) return;
      }
      if (!bytes) {
        stop();
        return controller.error(new Error(`[storage] ${key} could not be read past ${sent} of ${size} bytes`));
      }
      if (sent + bytes.byteLength > to) bytes = bytes.slice(0, to - sent);
      if (bytes.byteLength) controller.enqueue(bytes);
      sent += bytes.byteLength;
      if (sent >= to) return controller.close();
      while (asked < to && (coming.length === 0 || (coming.length < most && (allAhead < ALL_AHEAD || coming.length < ALWAYS_AHEAD)))) ask();
    },
    cancel: stop,
  }, { highWaterMark: 0 });
  return { size, body };
}

/** One object as R2 lists it. `size` is the billed byte count. */
export type StoredObject = { key: string; size: number; etag?: string };

/**
 * Every key under `prefix`, following continuation tokens to the end.
 *
 * R2 only — there is deliberately no local implementation. The one caller is
 * the backup mirror, which exists precisely because R2 is not the box, and a
 * "listing" of the local volume is just a directory walk it can do itself.
 *
 * Pages at 1,000 keys, which is the S3 maximum. Harbour's bucket is ~4,700
 * objects, so this is five requests.
 */
export async function listObjects(prefix = ""): Promise<StoredObject[]> {
  if (!isR2Configured()) throw new Error("listObjects is R2-only, and R2 is not configured");
  const out: StoredObject[] = [];
  let token: string | undefined;
  do {
    const q = new URLSearchParams({ "list-type": "2", "max-keys": "1000" });
    if (prefix) q.set("prefix", prefix);
    if (token) q.set("continuation-token", token);
    const res = await r2().fetch(`https://${r2host()}/${R2_BUCKET}?${q}`, { method: "GET", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`R2 list failed: ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const body = m[1]!;
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
      const size = /<Size>(\d+)<\/Size>/.exec(body)?.[1];
      // The MD5 of a single-PUT object (putObject never multiparts). Mirrors
      // use it to spot a SAME-SIZE overwrite — galley keys are rewritten in
      // place on an article rebuild, so size alone cannot prove sameness.
      const etag = /<ETag>&quot;([^&]*)&quot;<\/ETag>/.exec(body)?.[1] ?? /<ETag>"([^"]*)"<\/ETag>/.exec(body)?.[1];
      if (key === undefined) continue;
      // Keys are XML-escaped on the way out; a filename with an ampersand in it
      // arrives as &amp; and would never match the local file.
      const unescaped = key
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&amp;", "&");
      out.push({ key: unescaped, size: Number(size ?? 0), ...(etag ? { etag } : {}) });
    }
    // Truncated listings carry the token for the next page; the last one does not.
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
  } while (token);
  return out;
}

/**
 * Delete one file. True when it is gone (a key that was already missing counts),
 * false when storage refused, which is logged. Never throws for a refusal.
 *
 * 🛑 `everywhere` IS FOR A PERSON'S OWN FILES. With R2 on, the box still holds
 * a copy of every file on `STORAGE_DIR`: the nightly backup mirrors the bucket
 * down there (scripts/ops/storage-mirror.ts) and, on purpose, never deletes, so
 * a wrong delete in R2 can be undone from the volume. An ordinary delete (site
 * media, galleys, event attachments) leaves that copy alone. A member's photo,
 * UKCP uploads and proposal files pass `everywhere`, on erasure and whenever
 * one is replaced or removed: a file no row names any more is one an erasure
 * cannot find.
 */
export async function deleteObject(key: string, opts: { everywhere?: boolean } = {}): Promise<boolean> {
  if (!(await keepRevisionBytes(key, null))) return false;
  if (isR2Configured()) {
    // A refusal is a Response, not a throw: 403 for a revoked token, 5xx for an
    // outage. S3 answers 204 for a key that was never there; 404 is read the
    // same way.
    const res = await r2()
      .fetch(r2url(key), { method: "DELETE", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) })
      .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (res instanceof Error || !(res.ok || res.status === 404)) {
      console.error(`[storage] R2 refused to delete ${key}: ${res instanceof Error ? res.message : `HTTP ${res.status}`}`);
      return false;
    }
    if (!opts.everywhere) return true;
  }
  try {
    await unlink(localPath(key));
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") {
      console.error(`[storage] could not delete ${key} from ${LOCAL_DIR}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
  return true;
}

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `services/storage.ts` decides where every member photograph, CPD document,
 * journal galley and website file physically lives. The R2 half is dormant on
 * the box, so the local path is the only one run in anger.
 *
 * That is what makes switching R2 on a cut-over risk rather than a config
 * change — "possible in principle" is a FAIL. These do not replace a real
 * round-trip against a real bucket (scripts/ops/storage-doctor.ts is the gate
 * for that, and it needs the R2 keys). They cover what can be checked without
 * one: which backend gets chosen, that the local path cannot escape its
 * directory, and that an R2 request is aimed at the right URL with the right
 * method and bytes.
 *
 * Config is read at module load, so every case re-imports with its own env.
 */

const ENV_KEYS = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_JURISDICTION", "STORAGE_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp: string;
const realFetch = globalThis.fetch;

async function load(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  vi.resetModules();
  return import("../../src/services/storage.js");
}

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = await mkdtemp(join(tmpdir(), "harbour-storage-"));
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

describe("which backend is chosen", () => {
  it("stays local until ALL THREE keys are present", async () => {
    // The partial cases are the dangerous ones: a half-configured box that
    // looks switched on in the env file and is not.
    for (const partial of [
      {},
      { R2_ACCOUNT_ID: "acct" },
      { R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "key" },
      { R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret" },
    ]) {
      const s = await load({ ...partial, STORAGE_DIR: tmp });
      expect(s.storageBackend(), JSON.stringify(partial)).toBe("local");
      expect(s.isR2Configured()).toBe(false);
    }
  });

  it("treats an empty string as unset, which is how the compose file leaves it", async () => {
    // deploy/docker-compose.yml passes `${R2_ACCOUNT_ID:-}` — present and empty
    // on a box that has not been switched on. That must not read as configured.
    const s = await load({ R2_ACCOUNT_ID: "", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "", STORAGE_DIR: tmp });
    expect(s.storageBackend()).toBe("local");
  });

  it("switches to r2 on the full set", async () => {
    const s = await load({ R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret", STORAGE_DIR: tmp });
    expect(s.storageBackend()).toBe("r2");
  });
});

describe("the local backend", () => {
  it("round-trips bytes and then deletes them", async () => {
    const s = await load({ STORAGE_DIR: tmp });
    const body = new TextEncoder().encode("galley bytes");
    expect(await s.putObject("journal/abc/pdf.pdf", body, "application/pdf")).toBe(true);
    expect(await readFile(join(tmp, "journal/abc/pdf.pdf"))).toEqual(Buffer.from(body));
    expect(new TextDecoder().decode((await s.getObject("journal/abc/pdf.pdf"))!)).toBe("galley bytes");
    await s.deleteObject("journal/abc/pdf.pdf");
    expect(await s.getObject("journal/abc/pdf.pdf")).toBeNull();
  });

  it("returns null for a key that was never written, rather than throwing", async () => {
    const s = await load({ STORAGE_DIR: tmp });
    expect(await s.getObject("nothing/here.pdf")).toBeNull();
  });

  it("refuses a key that would escape the storage directory", async () => {
    const s = await load({ STORAGE_DIR: tmp });
    await expect(s.putObject("../../etc/passwd", new Uint8Array([1]), "text/plain")).rejects.toThrow("bad key");
    // A READ fails closed instead of throwing: the guard throws inside
    // getObject's own try/catch, so a traversal key is indistinguishable from a
    // missing one. That is the safe direction, and it is worth pinning — the
    // difference is invisible in the source.
    await expect(s.getObject("journal/../../../etc/passwd")).resolves.toBeNull();
  });
});

describe("the R2 backend", () => {
  /** Capture what would go over the wire, and answer as R2 would.
   *
   *  Assigned rather than `vi.spyOn`: aws4fetch signs the request and then
   *  calls the global `fetch`, and under Bun the spy did not take — the first
   *  version of this file made real network calls to acct123.r2.cloudflare\
   *  storage.com and failed on a 5s timeout rather than an assertion. */
  function stubFetch(reply: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; method: string; body: unknown }[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      // aws4fetch hands on a signed Request, so the method and URL are on it,
      // not on `init`.
      const req = input as Request;
      const url = typeof input === "string" ? input : (req?.url ?? String(input));
      const method = req?.method ?? init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });
      return Promise.resolve(reply(url, init ?? {}));
    }) as typeof fetch;
    return calls;
  }

  // A REAL-SHAPED account id: 32 hex characters. Not a secret — it is in every
  // R2 request URL — but it has to be the right shape or `r2Target` refuses it.
  const ACCT = "0123456789abcdef0123456789abcdef";
  const R2_ENV = { R2_ACCOUNT_ID: ACCT, R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret", R2_BUCKET: "harbour-live" };

  it("PUTs to the account's bucket at the object's key", async () => {
    const s = await load(R2_ENV);
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    expect(await s.putObject("website/images/abc/pic.jpg", new Uint8Array([1, 2, 3]), "image/jpeg")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe(`https://${ACCT}.r2.cloudflarestorage.com/harbour-live/website/images/abc/pic.jpg`);
  });

  it("🛑 sends a single-try PUT once, and calls only an HTTP refusal definite", async () => {
    const s = await load(R2_ENV);
    const put = () => s.putObjectOnce("k.pdf", new Uint8Array([1]), "application/pdf");
    for (const [status, says] of [[200, "stored"], [400, "refused"], [403, "refused"], [408, "unclear"], [409, "unclear"], [429, "unclear"], [500, "unclear"], [503, "unclear"]] as const) {
      const calls = stubFetch(() => new Response(null, { status }));
      expect(await put(), String(status)).toBe(says);
      expect(calls, String(status)).toHaveLength(1);
    }
    stubFetch(() => {
      throw new Error("connection lost");
    });
    expect(await put()).toBe("unclear");
  });

  it("🛑 sends a single-try PUT once even when a reused connection drops under it", () => {
    const env = { ...process.env, ...R2_ENV, STORAGE_DIR: tmp };
    const out = execFileSync("bun", ["tests/unit/storage-put-once.fixture.ts"], { env, encoding: "utf8", timeout: 20_000 });
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ result: "unclear", puts: 1 });
  }, 30_000);

  it("defaults the bucket name when R2_BUCKET is not set", async () => {
    const { R2_BUCKET: _omitted, ...withoutBucket } = R2_ENV;
    const s = await load(withoutBucket);
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    await s.putObject("k.pdf", new Uint8Array([1]), "application/pdf");
    expect(calls[0]!.url).toContain("/harbour-journal/");
  });

  it("🛑 will not build a target from something that is not an account id", async () => {
    // A Cloudflare API token pasted into R2_ACCOUNT_ID would otherwise be built
    // into a hostname the doctor prints, putting the token into a terminal and
    // an agent transcript. The only other symptom is "unknown certificate
    // verification error", which names nothing.
    //
    // r2Target returns null rather than a string containing the value, so a
    // caller cannot print it by accident.
    // The token-shaped case is SYNTHETIC: a test fixture is a permanent copy,
    // and the pre-commit ggshield hook refuses a real token. The prefix and
    // length are the whole point; the characters are not.
    const tokenShaped = `cfat_${"X".repeat(32)}${"0".repeat(16)}`;
    for (const bad of [tokenShaped, "not-hex-at-all", "abc123", ""]) {
      const s = await load({ ...R2_ENV, R2_ACCOUNT_ID: bad });
      expect(s.isAccountIdShaped(bad), bad).toBe(false);
      expect(s.r2Target(), bad).toBeNull();
    }
    // A real one is 32 hex characters, and is not a secret.
    const good = await load(R2_ENV);
    expect(good.isAccountIdShaped(ACCT)).toBe(true);
    expect(good.r2Target()).toBe(`${ACCT}.r2.cloudflarestorage.com/harbour-live`);
  });

  it("🛑 puts the JURISDICTION in the hostname, or an EU bucket is unreachable", async () => {
    // Cloudflare's EU restriction is what makes a bucket usable for member
    // photographs and CPD evidence, and it moves the S3 endpoint to
    // <account>.eu.r2.cloudflarestorage.com. Addressing an EU bucket at the
    // default host is not a permissions error — it is a different, non-existent
    // bucket. And the jurisdiction cannot be changed after creation, so getting
    // this wrong costs a second bucket and a second 690 MB migration.
    const s = await load({ ...R2_ENV, R2_JURISDICTION: "eu" });
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    await s.putObject("members/abc/photo.jpg", new Uint8Array([1]), "image/jpeg");
    expect(calls[0]!.url).toBe(`https://${ACCT}.eu.r2.cloudflarestorage.com/harbour-live/members/abc/photo.jpg`);
    expect(s.r2Target()).toBe(`${ACCT}.eu.r2.cloudflarestorage.com/harbour-live`);
  });

  it("uses the plain hostname when no jurisdiction is set", async () => {
    const s = await load(R2_ENV);
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    await s.putObject("k.pdf", new Uint8Array([1]), "application/pdf");
    expect(calls[0]!.url).toContain(`://${ACCT}.r2.cloudflarestorage.com/`);
    expect(calls[0]!.url).not.toContain(".eu.");
  });

  it("reports a rejected write as false rather than pretending it worked", async () => {
    const s = await load(R2_ENV);
    stubFetch(() => new Response("AccessDenied", { status: 403 }));
    expect(await s.putObject("k.pdf", new Uint8Array([1]), "application/pdf")).toBe(false);
  });

  it("🛑 returns null on a miss and does NOT fall back to the local volume", async () => {
    // This is the whole reason a migration has to run BEFORE the keys are set.
    // If this ever starts falling back, storage-migrate.ts stops being urgent —
    // and if it silently did fall back, switching R2 on would look fine while
    // half the files are still only on the box.
    const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
    const local = await load({ STORAGE_DIR: tmp });
    await local.putObject("journal/x/pdf.pdf", new TextEncoder().encode("on the volume"), "application/pdf");

    const r2 = await load({ ...R2_ENV, STORAGE_DIR: tmp });
    stubFetch(() => new Response(null, { status: 404 }));
    expect(await r2.getObject("journal/x/pdf.pdf")).toBeNull();
    void s;
  });

  it("returns the bytes R2 gives back", async () => {
    const s = await load(R2_ENV);
    stubFetch(() => new Response(new Uint8Array([9, 8, 7])));
    expect(await s.getObject("k.pdf")).toEqual(new Uint8Array([9, 8, 7]));
  });

  describe("deleteObject", () => {
    /** A file on the volume, as the nightly mirror leaves one there. */
    async function onTheVolume(key: string) {
      const local = await load({ STORAGE_DIR: tmp });
      await local.putObject(key, new Uint8Array([1]), "image/jpeg");
      return () => readFile(join(tmp, key)).then(() => true, () => false);
    }

    it("reports R2's refusal as false, and says so in the log", async () => {
      // A refusal comes back as a Response, not a throw: 403 for a revoked
      // token. Swallowing it let an erasure report files deleted that were not.
      const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
      stubFetch(() => new Response("AccessDenied", { status: 403 }));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await s.deleteObject("members/abc/photo.jpg")).toBe(false);
      expect(log.mock.calls.flat().join(" ")).toContain("members/abc/photo.jpg");
    });

    it("counts a key R2 does not have as deleted", async () => {
      const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
      for (const status of [204, 404]) {
        stubFetch(() => new Response(null, { status }));
        expect(await s.deleteObject("members/abc/photo.jpg"), `HTTP ${status}`).toBe(true);
      }
    });

    it("leaves the volume's copy alone on an ordinary delete", async () => {
      // The mirror never deletes, so a wrong delete in R2 can be undone from
      // the volume. An ordinary delete must not take that away.
      const exists = await onTheVolume("journal/x/pdf.pdf");
      const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
      const calls = stubFetch(() => new Response(null, { status: 204 }));
      expect(await s.deleteObject("journal/x/pdf.pdf")).toBe(true);
      expect(calls[0]!.method).toBe("DELETE");
      expect(await exists()).toBe(true);
    });

    it("🛑 deletes the volume's copy too when asked to delete it everywhere", async () => {
      // Erasure: an erased person's file must not live on in the box's copy
      // and every uploads archive after it.
      const exists = await onTheVolume("members/abc/photo.jpg");
      const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
      stubFetch(() => new Response(null, { status: 204 }));
      expect(await s.deleteObject("members/abc/photo.jpg", { everywhere: true })).toBe(true);
      expect(await exists()).toBe(false);
      // And a file the mirror never fetched is not an error.
      expect(await s.deleteObject("members/abc/never-mirrored.jpg", { everywhere: true })).toBe(true);
    });

    it("keeps the volume's copy when R2 refused, so nothing is half-deleted", async () => {
      const exists = await onTheVolume("members/abc/photo.jpg");
      const s = await load({ ...R2_ENV, STORAGE_DIR: tmp });
      stubFetch(() => new Response("AccessDenied", { status: 403 }));
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await s.deleteObject("members/abc/photo.jpg", { everywhere: true })).toBe(false);
      expect(await exists()).toBe(true);
    });
  });

  describe("listObjects", () => {
    const page = (keys: [string, number][], next?: string) =>
      `<?xml version="1.0"?><ListBucketResult>${keys
        .map(([k, n]) => `<Contents><Key>${k}</Key><Size>${n}</Size></Contents>`)
        .join("")}<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`;

    it("follows continuation tokens to the end", async () => {
      // A listing pages at the S3 maximum of 1,000 objects, and the Society's
      // bucket holds several pages' worth. A single-page implementation would look
      // fine on any small test and mirror only the first page of the Society's
      // files.
      const s = await load(R2_ENV);
      const pages = [page([["a", 1]], "TOKEN-1"), page([["b", 2]], "TOKEN-2"), page([["c", 3]])];
      let i = 0;
      const calls = stubFetch(() => new Response(pages[i++]!));
      const out = await s.listObjects();
      expect(out).toEqual([
        { key: "a", size: 1 },
        { key: "b", size: 2 },
        { key: "c", size: 3 },
      ]);
      expect(calls).toHaveLength(3);
      expect(calls[1]!.url).toContain("continuation-token=TOKEN-1");
      expect(calls[2]!.url).toContain("continuation-token=TOKEN-2");
    });

    it("unescapes XML entities in keys, so a filename with & still matches its file", async () => {
      // The library lets the Society name a file, and "Fees &amp; charges.pdf"
      // comes back escaped. Left as-is it would never match the object on disk
      // and the mirror would re-download it every night, forever.
      const s = await load(R2_ENV);
      stubFetch(() => new Response(page([["website/documents/Fees &amp; charges.pdf", 10]])));
      expect((await s.listObjects())[0]!.key).toBe("website/documents/Fees & charges.pdf");
    });

    it("passes the prefix through", async () => {
      const s = await load(R2_ENV);
      const calls = stubFetch(() => new Response(page([])));
      await s.listObjects("members/");
      expect(calls[0]!.url).toContain("prefix=members%2F");
    });

    it("refuses when R2 is not configured, rather than listing a directory", async () => {
      const s = await load({ STORAGE_DIR: tmp });
      await expect(s.listObjects()).rejects.toThrow("R2-only");
    });

    it("throws on a failed listing instead of reporting an empty bucket", async () => {
      // Silently returning [] would make the mirror think everything is already
      // current and the backup would quietly cover nothing.
      const s = await load(R2_ENV);
      stubFetch(() => new Response("AccessDenied", { status: 403 }));
      await expect(s.listObjects()).rejects.toThrow("403");
    });
  });

  it("DELETEs the object", async () => {
    const s = await load(R2_ENV);
    const calls = stubFetch(() => new Response(null, { status: 204 }));
    await expect(s.deleteObject("k.pdf")).resolves.toBe(true);
    expect(calls[0]!.method).toBe("DELETE");
  });

  it("reports a network failure as false rather than throwing", async () => {
    const s = await load(R2_ENV);
    // `as unknown as` because Bun's fetch type carries `preconnect`, which a
    // bare arrow does not have and this test does not need.
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(s.deleteObject("k.pdf")).resolves.toBe(false);
  });

  it("🛑 RETRIES a 5xx by itself, with backoff, and that is not free", async () => {
    // aws4fetch's AwsClient retries server errors on its own. Nothing in
    // services/storage.ts says so, and it is not visible at the call site: a
    // test asserting "a 500 is swallowed" times out at five seconds having made
    // seven DELETE attempts.
    //
    // Good for a transient blip; NOT free on a read. `getObject` is awaited
    // inside a page request, so an R2 outage does not 404 a member photograph,
    // it holds the request open through the whole backoff.
    const s = await load(R2_ENV);
    const calls = stubFetch(() => new Response(null, { status: 500 }));
    const outcome = await Promise.race([
      s.deleteObject("k.pdf").then(() => "returned"),
      new Promise<string>((resolve) => setTimeout(() => resolve("still retrying"), 800)),
    ]);
    expect(outcome).toBe("still retrying");
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((c) => c.method === "DELETE")).toBe(true);
  });
});

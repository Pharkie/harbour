import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isBroken, needsAttention } from "../../src/lib/link-check.js";

/**
 * What a redirect turns into (docs/reports.md, "Broken links").
 *
 * 🛑 A REDIRECT THAT ENDS ON A 200 IS NOT BROKEN. It is `redirected`, its own
 * count and filter, carrying the final address. A redirect that only changes
 * the scheme, adds or drops `www.`, or adds a trailing slash is `ok`. `broken`
 * is for a chain that ends on a 4xx/5xx, or one that never settles.
 *
 * 🛑 THIS FILE STARTS ITS OWN SERVER AND TALKS TO NOTHING ELSE, like its
 * sibling content-links-fetch-policy.integration.test.ts and for the same
 * reason: these are claims about what REAL 3xx answers do to the real client,
 * walked by hand with `redirect: "manual"`. Every request goes to a helper on
 * 127.0.0.1 on a port the OS picks; the public-looking hostnames below never
 * leave this process.
 *
 * The helper cannot see a scheme or a host — the seam that lets the checker
 * reach it rewrites both to loopback — so the ORIGINAL address travels in an
 * `x-asked` header and the helper answers by that. That is what makes
 * "http → https of the same path" expressible against one server.
 */

type Hit = { method: string; asked: string };

type Helper = {
  origin: string;
  hits: Hit[];
  close: () => Promise<void>;
};

const PUBLIC = "https://content.example.org";

async function startHelper(): Promise<Helper> {
  const hits: Hit[] = [];

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const asked = (req.headers["x-asked"] as string | undefined) ?? `${PUBLIC}${req.url ?? "/"}`;
    const url = new URL(asked);
    const path = url.pathname;
    hits.push({ method: req.method ?? "", asked });
    res.on("error", () => undefined);

    const redirect = (status: number, location: string): void => {
      res.writeHead(status, { location });
      res.end();
    };
    const answer = (status: number): void => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(status === 200 ? "hello" : "");
    };

    // ── Cosmetic redirects: the same page, canonicalised ────────────────────
    if (path === "/scheme") return url.protocol === "http:" ? redirect(301, `https://${url.host}${path}`) : answer(200);
    if (path === "/www") return url.hostname.startsWith("www.") ? answer(200) : redirect(301, `https://www.${url.host}${path}`);
    if (path === "/no-www") return url.hostname.startsWith("www.") ? redirect(301, `https://${url.hostname.slice(4)}${path}`) : answer(200);
    if (path === "/dir") return redirect(301, "/dir/");
    if (path === "/dir/") return answer(200);
    if (path === "/all-three") return url.protocol === "http:" ? redirect(301, `https://www.${url.host}${path}/`) : answer(404);
    if (path === "/all-three/") return url.hostname.startsWith("www.") ? answer(200) : answer(404);

    // ── Real moves that land ────────────────────────────────────────────────
    if (path === "/moved") return redirect(301, "/moved-here");
    if (path === "/moved-here") return answer(200);
    if (path === "/moved-away") return redirect(302, "https://elsewhere.example.org/landing");
    if (path === "/landing") return answer(200);
    if (path === "/moved-permanently") return redirect(308, "/moved-here");
    if (path === "/two-hops") return redirect(301, `https://${url.host}/two-hops-b`);
    if (path === "/two-hops-b") return redirect(302, "/moved-here");

    // ── Redirects that end badly ────────────────────────────────────────────
    if (path === "/moved-gone") return redirect(302, "/nowhere");
    if (path === "/moved-broken") return redirect(302, "/boom");
    if (path === "/boom") return answer(500);
    if (path === "/moved-guarded") return redirect(302, "/guarded");
    if (path === "/guarded") return answer(403);
    if (path === "/loop") return redirect(302, "/loop");
    if (path === "/no-location") {
      res.writeHead(301);
      res.end();
      return;
    }

    // ── No redirect at all, for the table's first rows ──────────────────────
    if (path === "/fine") return answer(200);
    return answer(404);
  };

  const server: Server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("what a redirect turns into", () => {
  let svc: typeof import("../../src/services/link-fetch.js");
  let helper: Helper;

  beforeAll(async () => {
    svc = await import("../../src/services/link-fetch.js");
    helper = await startHelper();
  });
  afterAll(async () => helper.close());

  /**
   * The checker addressing the helper as though it were the public internet.
   *
   * Every host and scheme collapses onto the helper's loopback origin — the
   * address policy would (rightly) refuse 127.0.0.1 as an entry address, and a
   * redirect to `www.` has to be followable — with the original address kept
   * in a header so the helper can tell `http://` from `https://` and `www.`
   * from bare. Nothing here reaches a socket outside this process.
   */
  const asPublicHost = (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const headers = new Headers(init.headers as HeadersInit | undefined);
    headers.set("x-asked", url);
    return fetch(`${helper.origin}${u.pathname}${u.search}`, { ...init, headers });
  };

  const check = (url: string) => svc.checkUrl(url, { fetchImpl: asPublicHost, sleep: async () => undefined });
  const asked = (from: number) => helper.hits.slice(from).map((h) => `${h.method} ${h.asked}`);

  // ── The classification table ─────────────────────────────────────────────

  it("a plain 200 is ok and a plain 404 is not found — the rows with no redirect in them", async () => {
    const fine = await check(`${PUBLIC}/fine`);
    expect(fine).toMatchObject({ outcome: "ok", statusCode: 200, redirectTarget: null, blockReason: null });

    const gone = await check(`${PUBLIC}/gone`);
    expect(gone).toMatchObject({ outcome: "not_found", statusCode: 404 });
    expect(isBroken(gone.outcome)).toBe(true);
  });

  it("🛑 http → https of the same page is ok, not redirected", async () => {
    const before = helper.hits.length;
    const result = await check(`http://content.example.org/scheme`);

    expect(result.outcome).toBe("ok");
    expect(result.statusCode).toBe(200);
    // Nothing to update, so no "where it landed" on the row.
    expect(result.redirectTarget).toBeNull();
    // The hop WAS walked — the answer came from the https address.
    expect(asked(before)).toEqual(["HEAD http://content.example.org/scheme", "HEAD https://content.example.org/scheme"]);
  });

  it("🛑 a move to a different page that lands on a 200 is redirected — not broken, not needing attention — with the final address", async () => {
    const result = await check(`${PUBLIC}/moved`);

    expect(result.outcome).toBe("redirected");
    expect(result.statusCode).toBe(200);
    expect(result.redirectTarget).toBe(`${PUBLIC}/moved-here`);
    expect(isBroken(result.outcome)).toBe(false);
    expect(needsAttention(result.outcome), "its own filter, not the default view").toBe(false);
  });

  it("🛑 a redirect that ends on a 404 is not found, and broken", async () => {
    const result = await check(`${PUBLIC}/moved-gone`);
    expect(result.outcome).toBe("not_found");
    expect(result.statusCode).toBe(404);
    // No "where it landed": the place it landed is the problem.
    expect(result.redirectTarget).toBeNull();
    expect(isBroken(result.outcome)).toBe(true);
  });

  it("a redirect that ends on a refusal is bot-protected, which is not broken either", async () => {
    const result = await check(`${PUBLIC}/moved-guarded`);
    expect(result).toMatchObject({ outcome: "bot_protected", statusCode: 403 });
    expect(isBroken(result.outcome)).toBe(false);
  });

  it("🛑 a redirect that never settles is unreachable — Too many redirects — and broken", async () => {
    const before = helper.hits.length;
    const result = await check(`${PUBLIC}/loop`);

    expect(result.outcome).toBe("unreachable");
    expect(result.blockReason).toBe("too_many_hops");
    expect(isBroken(result.outcome)).toBe(true);
    // The first request plus five hops, per method, and then it stops: the
    // cap is what stops an unbounded chain being an unbounded number of
    // chances to be walked somewhere (lib/link-check.ts, MAX_REDIRECT_HOPS).
    expect(asked(before).filter((a) => a.startsWith("HEAD"))).toHaveLength(6);
  });
});

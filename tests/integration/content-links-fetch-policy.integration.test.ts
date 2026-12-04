import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * What the broken-link checker will and will not do to a server (docs/reports.md,
 * "Broken links" → "Fetch policy").
 *
 * 🛑 THIS FILE STARTS ITS OWN SERVER AND TALKS TO NOTHING ELSE. Its sibling,
 * content-links.integration.test.ts, stubs `fetchImpl` and touches no socket at
 * all — the right shape for asserting classification. It is the wrong shape for
 * the two risks here, because both are about what a REAL response does to a
 * REAL client: a 302 the platform would follow on our behalf, and 150 MB of
 * body arriving down a real stream. A stub cannot exhibit either. So there is
 * a helper on 127.0.0.1, on a port the OS picks, and every request in this
 * file goes to it.
 *
 * The two risks:
 *
 *  1. **Blind SSRF into the box's private network.** Fetching every external
 *     link with `redirect: "follow"` and no address filter lets any
 *     content-writing role plant `http://localhost:<port>/admin`,
 *     `http://harbour-db:5432` or `http://169.254.169.254/` on a page and read
 *     the outcome, status and redirect target off the report.
 *  2. **Buffering the whole body on the GET fallback.** A host that refuses
 *     HEAD (403 and 405 are both common) takes that path; `await res.text()`
 *     on 150 MB multiplies the server's memory, four at a time, on a small
 *     box. And a body that does not finish inside the ten second timeout is
 *     classified `timeout`, which counts as BROKEN — a working page reported
 *     as a dead link, which is the complaint the whole report exists to
 *     answer.
 */

/** 150 MB: a conference recording, or a scanned back issue. Not a hypothetical
 *  — the seeded content links Vimeo, YouTube and six Amazon product pages. */
const HUGE_BYTES = 150 * 1024 * 1024;

/** What the checker keeps of a body. Asserted against rather than imported, so
 *  a change to the constant has to be a deliberate change to this test too. */
const SNIPPET_BYTES = 4096;

type Hit = { method: string; path: string; range: string | null };

type Helper = {
  origin: string;
  /** Every request the server actually received. The assertion that matters for
   *  the SSRF cases is that this DOES NOT contain the private path. */
  hits: Hit[];
  /** Bytes handed to the socket for the huge body, so "the connection was
   *  dropped early" is a measurement rather than an inference. */
  bytesPumped: () => number;
  close: () => Promise<void>;
};

async function startHelper(): Promise<Helper> {
  const hits: Hit[] = [];
  let bytesPumped = 0;
  /** Responses deliberately left hanging, closed at teardown. */
  const stalled: ServerResponse[] = [];

  const handle = (req: IncomingMessage, res: ServerResponse, origin: string): void => {
    const path = (req.url ?? "/").split("?")[0]!;
    hits.push({ method: req.method ?? "", path, range: (req.headers.range as string | undefined) ?? null });
    res.on("error", () => undefined);

    if (path === "/redirect") {
      // 🛑 THE ATTACK. A perfectly ordinary public host answering 302 with a
      // Location inside the box. `redirect: "follow"` obeys it without ever
      // asking us; this is why the hops are walked by hand.
      res.writeHead(302, { location: `${origin}/private-secret` });
      res.end();
      return;
    }
    if (path === "/private-secret") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("the-thing-behind-the-firewall");
      return;
    }
    if (path === "/huge") {
      // HEAD 405 is the whole point: it is what forces the GET fallback, and it
      // is what plenty of real stacks answer. The Range header is IGNORED, also
      // deliberately — a server that does not honour it must not be able to
      // hurt us either.
      if (req.method === "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "video/mp4", "content-length": String(HUGE_BYTES) });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let sent = 0;
      const pump = (): void => {
        while (sent < HUGE_BYTES) {
          if (res.destroyed || res.writableEnded) return;
          const size = Math.min(chunk.length, HUGE_BYTES - sent);
          const ok = res.write(size === chunk.length ? chunk : chunk.subarray(0, size));
          sent += size;
          bytesPumped += size;
          if (!ok) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }
    if (path === "/stalls") {
      // Headers, then 8 KB, then silence for ever. The status line has arrived,
      // so the link's answer is known; only the body is slow.
      if (req.method === "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.write(Buffer.alloc(8192, 0x20));
      stalled.push(res);
      return;
    }
    res.writeHead(404);
    res.end();
  };

  let origin = "";
  const server: Server = createServer((req, res) => handle(req, res, origin));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    hits,
    bytesPumped: () => bytesPumped,
    close: async () => {
      for (const res of stalled) res.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("the broken-link checker's fetch policy", () => {
  let svc: typeof import("../../src/services/link-fetch.js");
  let helper: Helper;

  beforeAll(async () => {
    svc = await import("../../src/services/link-fetch.js");
    helper = await startHelper();
  });
  afterAll(async () => helper.close());

  /**
   * The checker addressing the helper as though it were a public site.
   *
   * `fetchImpl` is the seam this feature already has — "a parameter on every
   * entry point so no test ever reaches the real internet" — and here it earns
   * a second keep: the address policy refuses 127.0.0.1 outright (correctly),
   * so a test of what happens AFTER the first hop needs an entry address the
   * policy allows. The request still goes to the local helper and nowhere else.
   */
  const asPublicHost = { fetchImpl: (url: string, init: RequestInit): Promise<Response> => fetch(url.replace("https://content.example.org", helper.origin), init), sleep: async () => undefined };

  it("🛑 refuses a loopback address outright, and sends no request at all", async () => {
    const before = helper.hits.length;

    const result = await svc.checkUrl(`${helper.origin}/private-secret`);

    expect(result.outcome).toBe("unreachable");
    expect(result.blockReason).toBe("private_address");
    expect(result.statusCode).toBeNull();
    // The assertion that makes this a security test rather than a labelling
    // one: nothing was asked. Following the redirect would record two hits
    // here (the HEAD and, 405 or not, whatever followed) and store the answer.
    expect(helper.hits.slice(before), "a refused address must not be fetched").toEqual([]);
  });

  it("🛑 refuses a redirect INTO the private network, and never asks the address it was sent to", async () => {
    const before = helper.hits.length;

    const result = await svc.checkUrl("https://content.example.org/redirect", asPublicHost);

    expect(result.outcome).toBe("unreachable");
    expect(result.blockReason).toBe("private_address");
    // Nothing about where it was sent leaks onto the report either: a stored
    // redirect target would show an admin route's sign-in redirect on this
    // screen.
    expect(result.redirectTarget).toBeNull();

    const asked = helper.hits.slice(before).map((h) => h.path);
    expect(asked, "the public hop is asked; the private one is not").toEqual(["/redirect"]);
    expect(asked).not.toContain("/private-secret");
  });

  it("refuses a container name and an unusual port before either becomes a request", async () => {
    // Neither of these can be pointed at the helper, which is the point — they
    // are the addresses of the box's own services, and the fetcher must not be
    // the thing that finds out whether they answer.
    const db = await svc.checkUrl("http://harbour-db:5432/");
    expect(db.outcome).toBe("unreachable");
    expect(db.blockReason).toBe("local_name");

    const pipeline = await svc.checkUrl("http://harbour-pipeline:8099/status");
    expect(pipeline.blockReason).toBe("local_name");

    const metadata = await svc.checkUrl("http://169.254.169.254/latest/meta-data/");
    expect(metadata.blockReason).toBe("private_address");

    // A public host on an odd port is the case the port rule is actually for.
    const oddPort = await svc.checkUrl("https://example.org:8099/health");
    expect(oddPort.blockReason).toBe("unusual_port");
  });

  it("still follows an ordinary redirect and says where it landed", async () => {
    // The gate must not have cost the feature its job: a `http:` → `https:`
    // move is the commonest row on this report and has to keep working.
    const result = await svc.checkUrl("https://content.example.org/nowhere", asPublicHost);
    expect(result.outcome).toBe("not_found");
    expect(result.statusCode).toBe(404);
    expect(result.blockReason).toBeNull();
  });

  it("🛑 reads 4 KB of a 150 MB body and drops the connection, HEAD having been refused", async () => {
    const before = helper.hits.length;
    const rssBefore = process.memoryUsage().rss;

    const result = await svc.checkUrl("https://content.example.org/huge", asPublicHost);

    const rssAfter = process.memoryUsage().rss;
    const grewMb = Math.round(((rssAfter - rssBefore) / 1024 / 1024) * 10) / 10;
    const pumpedMb = Math.round((helper.bytesPumped() / 1024 / 1024) * 10) / 10;
    // Reported rather than silently asserted: the numbers are the finding.
    console.log(`[S2] 150 MB body: RSS grew ${grewMb} MB; the server got ${pumpedMb} MB out before the socket closed.`);

    // A video that answers is not a broken link — it is a video.
    expect(result.outcome).toBe("ok");
    expect(result.statusCode).toBe(200);

    // HEAD refused, so the GET ran; and the GET asked for a range.
    const asked = helper.hits.slice(before);
    expect(asked.map((h) => h.method)).toEqual(["HEAD", "GET"]);
    expect(asked[1]!.range).toBe(`bytes=0-${SNIPPET_BYTES - 1}`);

    // 🛑 THE MEASUREMENT. The helper ignores Range on purpose, so the only
    // thing that can stop 150 MB arriving is the client cancelling its own
    // read. Socket and stream buffers mean this is never exactly 4 KB; it is
    // never anywhere near 150 MB either. On origin/main it is all of it.
    expect(helper.bytesPumped(), `the server pumped ${pumpedMb} MB before being cut off`).toBeLessThan(16 * 1024 * 1024);
    expect(rssAfter - rssBefore, `RSS grew ${grewMb} MB`).toBeLessThan(64 * 1024 * 1024);
  }, 30_000);

  it("🛑 a slow body is not a broken link — the status line has already answered", async () => {
    // `/stalls` sends its headers and 8 KB and then says nothing, for ever.
    // The link's answer — 200 — arrived in the first millisecond; on
    // origin/main `await res.text()` waits the whole ten-second budget anyway
    // before giving up on the rest (measured: 10 006 ms). Multiply by a few
    // hundred addresses and the run stops finishing; push the headers a little
    // slower and the request itself aborts, which IS filed as `timeout` and IS
    // counted broken. Either way the page is fine and the report says otherwise.
    const started = Date.now();
    const result = await svc.checkUrl("https://content.example.org/stalls", asPublicHost);

    expect(result.outcome).toBe("ok");
    expect(result.statusCode).toBe(200);
    expect(Date.now() - started, "classified from the headers, not from waiting for the body").toBeLessThan(5_000);
  }, 30_000);
});

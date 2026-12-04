import { describe, expect, it } from "vitest";

import { RETRY_AFTER_MS } from "../../src/lib/link-check.js";
import { checkUrl, fetchWithinPolicy, type FetchInit, type FetchLike } from "../../src/services/link-fetch.js";

/**
 * A public-looking name is judged by the addresses it resolves to, at the first
 * hop and at every redirect, and the request goes to the address judged.
 * `lookup` stands in for DNS and `fetchImpl` records what was asked, so nothing
 * here touches the network.
 */
describe("fetchWithinPolicy and where a name resolves", () => {
  const PUBLIC = "93.184.215.14";

  function recorder() {
    const asked: { url: string; init: FetchInit }[] = [];
    const fetchImpl = async (url: string, init: FetchInit): Promise<Response> => {
      asked.push({ url, init });
      if ((init.headers as Record<string, string>).host === "public.example.org" && url.endsWith("/moved")) return new Response(null, { status: 302, headers: { location: "https://inside.example.org/admin" } });
      return new Response("ok", { status: 200 });
    };
    return { asked, fetchImpl };
  }

  it("refuses a name that resolves inside, and a redirect to one, before asking it", async () => {
    const inside = [["127.0.0.1"], ["10.0.0.5"], ["169.254.169.254"], ["::1"], ["fe80::1"], ["fd00::1"], ["::ffff:127.0.0.1"], [PUBLIC, "172.16.4.1"]];
    for (const addresses of inside) {
      const { asked, fetchImpl } = recorder();
      const result = await fetchWithinPolicy("https://inside.example.org/", { method: "GET", fetchImpl, lookup: async () => addresses });
      expect(result, addresses.join(" ")).toEqual({ kind: "refused", reason: "private_address" });
      expect(asked, addresses.join(" ")).toEqual([]);
    }

    const { asked, fetchImpl } = recorder();
    const lookup = async (host: string) => (host === "inside.example.org" ? ["127.0.0.1"] : [PUBLIC]);
    expect(await fetchWithinPolicy("https://public.example.org/moved", { method: "GET", fetchImpl, lookup })).toEqual({ kind: "refused", reason: "private_address" });
    expect(asked.map((a) => a.url)).toEqual([`https://${PUBLIC}/moved`]);
  });

  it("🛑 asks the address it judged, not the name again, so a rebinding answer changes nothing", async () => {
    const { asked, fetchImpl } = recorder();
    const result = await fetchWithinPolicy("https://public.example.org/page", { method: "GET", fetchImpl, lookup: async () => ["2606:2800:21f:cb07:6820:80da:af6b:8b2c", PUBLIC] });

    expect(result).toMatchObject({ kind: "answered", landed: "https://public.example.org/page" });
    expect(asked).toHaveLength(1);
    // IPv4 first; the name travels as the Host header and the TLS server name.
    expect(asked[0]!.url).toBe(`https://${PUBLIC}/page`);
    expect((asked[0]!.init.headers as Record<string, string>).host).toBe("public.example.org");
    expect(asked[0]!.init.tls?.serverName).toBe("public.example.org");
  });
});

/**
 * The one checker both jobs call. A fetch that answers per method, in turn, so
 * a retry can be given a different answer from the first try.
 */
describe("checkUrl", () => {
  type Answer = number | Error | Response;
  const stub = (answers: { HEAD?: Answer[]; GET?: Answer[] }): FetchLike & { calls: string[] } => {
    const calls: string[] = [];
    const fn = async (_url: string, init: FetchInit): Promise<Response> => {
      const method = String(init.method) as "HEAD" | "GET";
      calls.push(method);
      const queue = answers[method] ?? [];
      const a = queue.length > 1 ? queue.shift()! : queue[0];
      if (a == null) throw new Error("unexpected method");
      if (a instanceof Error) throw a;
      return a instanceof Response ? a : new Response(null, { status: a });
    };
    return Object.assign(fn, { calls });
  };
  const slept: number[] = [];
  const sleep = async (ms: number) => {
    slept.push(ms);
  };

  it("stops at a HEAD that answers, so a working site costs one request", async () => {
    const f = stub({ HEAD: [200] });
    expect(await checkUrl("https://ok.test/", { fetchImpl: f, sleep })).toMatchObject({ outcome: "ok", statusCode: 200 });
    expect(f.calls).toEqual(["HEAD"]);
  });

  it("falls back to GET when HEAD is mishandled, and the GET decides", async () => {
    const f = stub({ HEAD: [405], GET: [200] });
    expect(await checkUrl("https://fussy.test/", { fetchImpl: f, sleep })).toMatchObject({ outcome: "ok", statusCode: 200 });
    expect(f.calls).toEqual(["HEAD", "GET"]);
  });

  it("🛑 asks a 5xx again before believing it, and the second answer stands", async () => {
    slept.length = 0;
    const f = stub({ HEAD: [502, 200], GET: [502] });
    expect(await checkUrl("https://blip.test/", { fetchImpl: f, sleep })).toMatchObject({ outcome: "ok", statusCode: 200 });
    expect(f.calls).toEqual(["HEAD", "GET", "HEAD"]);
    expect(slept).toEqual([RETRY_AFTER_MS]);

    const down = stub({ HEAD: [500], GET: [500] });
    expect(await checkUrl("https://down.test/", { fetchImpl: down, sleep })).toMatchObject({ outcome: "server_error", statusCode: 500 });
    expect(down.calls).toEqual(["HEAD", "GET", "HEAD", "GET"]);
  });

  it("🛑 calls a Cloudflare challenge bot-protected on the first pass, never broken", async () => {
    const challenge = () => new Response("<title>Just a moment...</title>", { status: 503, headers: { server: "cloudflare" } });
    const f = stub({ HEAD: [challenge()], GET: [challenge()] });
    expect(await checkUrl("https://guarded.test/", { fetchImpl: f, sleep })).toMatchObject({ outcome: "bot_protected", statusCode: 503 });
    expect(f.calls).toEqual(["HEAD", "GET"]);
  });

  it("does not ask twice about a missing page or an address it will not fetch", async () => {
    const gone = stub({ HEAD: [404], GET: [404] });
    expect(await checkUrl("https://gone.test/", { fetchImpl: gone, sleep })).toMatchObject({ outcome: "not_found" });
    expect(gone.calls).toEqual(["HEAD", "GET"]);

    const none = stub({});
    expect(await checkUrl("wwwexample", { fetchImpl: none, sleep })).toMatchObject({ outcome: "unreachable", blockReason: "unsupported_scheme" });
    expect(none.calls).toEqual([]);
  });
});

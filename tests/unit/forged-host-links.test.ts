import type { IncomingMessage } from "node:http";

import { createRequestFromNodeRequest } from "astro/app/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { allowedDomains } from "../../src/lib/allowed-domains.js";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS } from "../../src/lib/org.js";

// A reset link is emailed with an origin taken from configuration. A request
// whose Host was forged to a stranger's site must never put that site in it.

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const enqueueAddressRequest = vi.hoisted(() => vi.fn(async (_r: { baseUrl: string }) => undefined));
vi.mock("../../src/services/jobs.js", () => ({ enqueueAddressRequest }));
vi.mock("../../src/services/rate-limit.js", () => ({ clientIp: () => "203.0.113.9", consume: async () => true }));
const issueAdminResetLink = vi.hoisted(() => vi.fn(async (_a: unknown, _id: string, _o: { baseUrl: string }) => ({ emailed: true })));
vi.mock("../../src/services/password-reset.js", () => ({ issueAdminResetLink }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("emailed links and a forged Host", () => {
  it("forgot-password queues the configured origin, not the forged one", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", `https://${ORG_PUBLIC_HOSTS[0]}`);
    const { POST } = await import("../../src/pages/api/auth/forgot-password.js");
    const url = new URL("https://evil.example/api/auth/forgot-password");
    const request = new Request(url, { method: "POST", body: new URLSearchParams({ email: "a@example.org" }) });
    await (POST as unknown as (c: unknown) => Promise<Response>)({ request, url, redirect: (to: string) => new Response(null, { status: 303, headers: { location: to } }), clientAddress: "198.51.100.9" });
    expect(enqueueAddressRequest).toHaveBeenCalledTimes(1);
    const queued = enqueueAddressRequest.mock.calls[0]![0] as { baseUrl: string };
    expect(queued.baseUrl).toBe(`https://${ORG_PUBLIC_HOSTS[0]}`);
    expect(queued.baseUrl).not.toContain("evil");
  });

  it("the admin's password link takes the configured origin, and the host a member used stays on the list", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", `https://${ORG_PUBLIC_HOSTS[0]}`);
    const { POST } = await import("../../src/pages/api/members/[id]/password.js");
    const call = async (host: string) => {
      const url = new URL(`https://${host}/api/members/m1/password`);
      const request = new Request(url, { method: "POST", body: JSON.stringify({ route: "send" }) });
      await (POST as unknown as (c: unknown) => Promise<Response>)({ request, url, params: { id: "m1" }, locals: { actor: { id: "a", role: "superadmin" } } });
      return issueAdminResetLink.mock.calls.at(-1)![2].baseUrl;
    };
    expect(await call("evil.example")).toBe(`https://${ORG_PUBLIC_HOSTS[0]}`);
    expect(await call(ORG_ADMIN_HOST)).toBe(`https://${ORG_ADMIN_HOST}`);
  });
});

describe("the middleware and a foreign Host", () => {
  it("refuses it before anything else, and lets the liveness probe through by any name", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", `https://${ORG_PUBLIC_HOSTS[0]}`);
    const { onRequest } = await import("../../src/middleware.js");
    const run = (u: string, method = "GET") => {
      const url = new URL(u);
      const next = vi.fn(async () => new Response("ok"));
      return { next, res: (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)({ url, request: new Request(url, { method }), cookies: { get: () => undefined }, locals: {} }, next) };
    };
    const refused = run("https://evil.example/account");
    expect((await refused.res).status).toBe(421);
    expect(refused.next).not.toHaveBeenCalled();
    // The liveness probe answers by container name, on GET and HEAD only.
    for (const method of ["GET", "HEAD"]) {
      const probe = run("http://harbour-app:4321/api/health", method);
      expect((await probe.res).status).toBe(200);
      expect(probe.next).toHaveBeenCalledTimes(1);
    }
    // Any other path, or method, by that name is refused.
    for (const [path, method] of [["/account", "GET"], ["/api/auth/login", "POST"], ["/api/health", "POST"], ["/api/health/x", "GET"]] as const) {
      const r = run(`http://harbour-app:4321${path}`, method);
      expect((await r.res).status).toBe(421);
      expect(r.next).not.toHaveBeenCalled();
    }
  });
});

// Through the adapter's own request builder: for a host it was not told of, the
// URL says `localhost`, so only the header says what the caller asked for.
describe("the middleware behind Astro's Node adapter", () => {
  const status = async (host: string, built: string) => {
    const { onRequest } = await import("../../src/middleware.js");
    const req = { method: "GET", url: "/account", headers: { host }, socket: { on() {}, off() {} } } as unknown as IncomingMessage;
    const request = createRequestFromNodeRequest(req, { allowedDomains: allowedDomains([ORG_ADMIN_HOST, ...ORG_PUBLIC_HOSTS], built), port: 4321 });
    const context = { url: new URL(request.url), request, cookies: { get: () => undefined }, locals: {} };
    const res = await (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)(context, async () => new Response("ok"));
    return { url: new URL(request.url).host, status: res.status };
  };

  it("refuses an unlisted host on a local installation, whose URL reads localhost", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", "http://localhost:4321");
    expect(await status("evil.example", "http://localhost:4321")).toEqual({ url: "localhost:4321", status: 421 });
  });

  it("keeps a loopback server's own port when it is not the built one", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", "http://localhost:4321");
    expect((await status("localhost:4322", "http://localhost:4321")).url).toBe("localhost:4322");
  });

  it("names no loopback host unless the build was made for a local address", () => {
    const site = allowedDomains([ORG_ADMIN_HOST], undefined);
    expect(site).toEqual([{ hostname: ORG_ADMIN_HOST, protocol: "https" }]);
    expect(allowedDomains([ORG_ADMIN_HOST], `https://${ORG_ADMIN_HOST}`)).toEqual(site);
  });
});

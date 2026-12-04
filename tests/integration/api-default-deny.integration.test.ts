import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const hasDb = await testDbAvailable();

/**
 * /api IS DEFAULT-DENY FOR A SIGNED-OUT REQUEST (src/lib/public-api.ts).
 *
 * 🛑 THIS FILE ASKS EVERY ROUTE, NOT A LIST OF THEM. Every method of every file
 * under src/pages/api is requested signed out through the real middleware. One
 * off the public list must be refused there, before its handler runs; one on
 * it must reach its handler. A new route is in the sweep the day it is
 * written, and an entry naming a route that no longer exists fails here.
 */
describe.skipIf(!hasDb)("/api refuses a signed-out request off the public list (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let onRequest: Handler;
  let publicApi: typeof import("../../src/lib/public-api.js");
  let auth: typeof import("../../src/services/auth.js");
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    auth = await import("../../src/services/auth.js");
    publicApi = await import("../../src/lib/public-api.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    await resetDb();
  });

  const API = join(import.meta.dirname, "../../src/pages/api");
  function routeFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? routeFiles(p) : p.endsWith(".ts") ? [p] : [];
    });
  }
  /** Every route and method as `METHOD /api/pattern`, with a concrete path. */
  const routes = routeFiles(API).flatMap((abs) => {
    const pattern = `/api/${relative(API, abs).replace(/\.ts$/, "").replace(/(^|\/)index$/, "")}`;
    const path = pattern.replace(/\[\w+\]/g, "00000000-0000-4000-8000-000000000000");
    const methods = [...readFileSync(abs, "utf8").matchAll(/export (?:const|async function) (GET|POST|PUT|PATCH|DELETE|ALL)\b/g)].map((m) => m[1]!);
    return methods.map((method) => ({ method: method === "ALL" ? "GET" : method, pattern, path }));
  });

  async function ask(method: string, path: string, headers: Record<string, string> = {}, token?: string) {
    const url = new URL(`http://localhost${path}`);
    const cookies = {
      get: (name: string) => (token && name === auth.SESSION_COOKIE ? { value: token } : undefined),
      has: () => false,
      set: () => {},
      delete: () => {},
    };
    let reached = false;
    // Same-origin, so the CSRF check before the wall never answers for it.
    const request = new Request(url, { method, headers: { origin: url.origin, ...headers } });
    const res = await onRequest({ request, url, cookies, locals: {} }, async () => {
      reached = true;
      return new Response(null, { status: 204 });
    });
    return { status: res.status, location: res.headers.get("location"), reached };
  }

  it("refuses every route off the list before its handler runs, and names only real routes", async () => {
    expect(routes.length).toBeGreaterThan(300);
    const wrong: string[] = [];
    for (const r of routes) {
      const listed = publicApi.PUBLIC_API_MATCHERS.some((e) => e.method === r.method && e.pattern.test(r.path));
      const res = await ask(r.method, r.path, { accept: "application/json" });
      if (listed ? !res.reached : res.reached || res.status !== 403) wrong.push(`${r.method} ${r.pattern}: ${res.status}${res.reached ? ", reached" : ""}`);
    }
    expect(wrong).toEqual([]);
    const unmatched = publicApi.PUBLIC_API_MATCHERS.filter((e) => !routes.some((r) => r.method === e.method && e.pattern.test(r.path))).map((e) => e.line);
    expect(unmatched).toEqual([]);
  });

  it("refuses a public form's oversized body before anything reads it", async () => {
    const big = String(publicApi.PUBLIC_FORM_MAX_BYTES + 1);
    expect(await ask("POST", "/api/contact", { accept: "application/json", "content-length": big })).toMatchObject({ status: 413, reached: false });
    expect(await ask("POST", "/api/membership/join", { accept: "text/html", "content-length": big })).toMatchObject({ status: 413, reached: false });
    // A body that states no length is refused as the proposals form refuses it.
    expect(await ask("POST", "/api/auth/login", { "transfer-encoding": "chunked" })).toMatchObject({ status: 413, reached: false });
    expect(await ask("POST", "/api/contact", { "content-length": "2048" })).toMatchObject({ reached: true });
    // The call for proposals takes files and sets its own limit; a webhook is not a form.
    expect(await ask("POST", "/api/events/00000000-0000-4000-8000-000000000000/proposals", { "content-length": big })).toMatchObject({ reached: true });
    expect(await ask("POST", "/api/stripe/webhook", { "content-length": big })).toMatchObject({ reached: true });
  });

  it("sends a signed-out form post to sign in, and lets a signed-in member through", async () => {
    const back = await ask("POST", "/api/account/details", { accept: "text/html", referer: "http://localhost/account/details", "content-type": "application/json" });
    expect(back).toMatchObject({ status: 303, location: "/sign-in?next=%2Faccount%2Fdetails", reached: false });

    const [m] = await db.insert(schema.members).values({ email: "wall@example.org", firstName: "Wall", lastName: "Test" }).returning();
    const { token } = await auth.createSession(m!.id);
    expect(await ask("POST", "/api/account/details", { accept: "application/json", "content-type": "application/json" }, token)).toMatchObject({ reached: true });
  });
});

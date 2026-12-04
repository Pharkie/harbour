import { afterEach, describe, expect, it, vi } from "vitest";

import { testDbAvailable } from "./helpers.js";

/**
 * Before launch the committee beta runs a test key, and no screen draws a card
 * button (`cardsOpenAtLaunch`). The routes behind those buttons refuse the same,
 * before Stripe is asked anything, so a hand-made post cannot put a test card on
 * a real member's account. A new join is not a card capture for an existing
 * member and is left alone.
 */
const hasDb = await testDbAvailable();

const ctx = (path: string, body: FormData) =>
  ({
    request: new Request(`http://localhost${path}`, { method: "POST", body }),
    url: new URL(`http://localhost${path}`),
    clientAddress: "127.0.0.1",
    locals: { actor: { id: "00000000-0000-4000-8000-000000000001", role: "member" }, member: { id: "00000000-0000-4000-8000-000000000001" } },
    cookies: { set: () => undefined },
    redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
  }) as never;

async function beta(): Promise<void> {
  vi.resetModules();
  vi.stubEnv("HARBOUR_ENV", "preview");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
}

describe.skipIf(!hasDb)("card capture before launch (integration)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("the account card's route sends them back to their account", async () => {
    await beta();
    const route = await import("../../src/pages/api/account/billing-portal.js");
    const res = (await route.POST(ctx("/api/account/billing-portal", new FormData()))) as Response;
    expect(res.headers.get("location")).toBe("/account");
  });

  it("Renew now from each screen goes back to that screen", async () => {
    await beta();
    const route = await import("../../src/pages/api/membership/join.js");
    for (const [from, to] of [["account", "/account"], ["welcome-card", "/welcome/step/card"], ["renew-card", "/renew/step/card"]] as const) {
      const body = new FormData();
      body.set("tierSlug", "uk-member");
      body.set("from", from);
      const res = (await route.POST(ctx("/api/membership/join", body))) as Response;
      expect(res.headers.get("location"), from).toBe(to);
    }
  });

  it("the card step's route refuses in both modes", async () => {
    await beta();
    const route = await import("../../src/pages/api/welcome/card.js");
    for (const [mode, to] of [["welcome", "/welcome/step/card"], ["renew", "/renew/step/card"]] as const) {
      const body = new FormData();
      body.set("mode", mode);
      const res = (await route.POST(ctx("/api/welcome/card", body))) as Response;
      expect(res.headers.get("location"), mode).toBe(to);
    }
  });
});

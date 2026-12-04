import { eq } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A COMMITTEE MEMBER WALKS THE WELCOME STEPS BEFORE SETTING UP TWO-FACTOR.
 *
 * Most of the committee hold a staff role, and the welcome email lands them on
 * the member welcome steps before they have ever opened Harbour. The staff
 * two-factor gate refused every `/api/welcome/*` form post with a raw JSON 403,
 * so not one step could be saved. The steps act on the signed-in member's own
 * record only, the rule `/api/account` is exempt under, so they are exempt too;
 * the admin surface stays shut until two-factor is on.
 *
 * The middleware itself imports `astro:middleware` and cannot load here, so its
 * wiring is pinned by source, as `staff-2fa.integration.test.ts` does.
 */
describe.skipIf(!hasDb)("an unenrolled staff member and the welcome steps (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let tf: typeof import("../../src/services/two-factor.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    tf = await import("../../src/services/two-factor.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    vi.stubEnv("STAFF_2FA_REQUIRED", "true");
  });

  const aStaffMember = async () => {
    const [m] = await db.insert(schema.members).values({ email: "committee@example.org", firstName: "Committee", lastName: "Member" }).returning();
    await db.insert(schema.memberRoles).values({ memberId: m!.id, role: "registration_admin" });
    return { id: m!.id, actor: { id: m!.id, role: "registration_admin" as const, roles: ["registration_admin" as const] } };
  };

  const post = (route: { POST: (ctx: never) => unknown }, path: string, actor: unknown, fields: Record<string, string>): Promise<Response> => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return route.POST({
      request: new Request(`http://localhost${path}`, { method: "POST", body }),
      url: new URL(`http://localhost${path}`),
      locals: { actor, member: { id: (actor as { id: string }).id } },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
    } as never) as Promise<Response>;
  };

  it("every welcome step's route is open to them, so each form post reaches its handler", async () => {
    const { id, actor } = await aStaffMember();
    const dir = fileURLToPath(new URL("../../src/pages/api/welcome/", import.meta.url));
    // Listed from disk, so a step added tomorrow is covered tomorrow.
    const routes = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => `/api/welcome/${f.replace(/\.ts$/, "")}`);
    expect(routes).toContain("/api/welcome/email-prefs");
    for (const path of routes) expect(await tf.staffApiNeedsTwoFactor(id, actor, path), path).toBe(false);
  });

  it("🛑 and the admin surface stays shut to them until two-factor is on", async () => {
    const { id, actor } = await aStaffMember();
    const [other] = await db.insert(schema.members).values({ email: "someone@example.org", firstName: "Some", lastName: "One" }).returning();
    for (const path of ["/api/members", `/api/members/${other!.id}`, `/api/members/${id}`, "/api/campaigns", "/api/welcomes", "/api/welcome-admin"]) {
      expect(await tf.staffApiNeedsTwoFactor(id, actor, path), path).toBe(true);
    }
    await db.insert(schema.memberTwoFactor).values({ memberId: id, secret: "stub", confirmedAt: new Date() });
    expect(await tf.staffApiNeedsTwoFactor(id, actor, "/api/members")).toBe(false);
  });

  it("they save the email and Find a therapist steps on their own record and move on", async () => {
    const { id, actor } = await aStaffMember();

    const emailRoute = await import("../../src/pages/api/welcome/email-prefs.js");
    const prefsRes = await post(emailRoute, "/api/welcome/email-prefs", actor, { mode: "welcome", prefsSubmitted: "1", "cat:journal": "1" });
    expect(prefsRes.status).toBe(303);
    expect(prefsRes.headers.get("location")).toMatch(/^\/welcome\/step\//);
    const [afterPrefs] = await db.select({ optIn: schema.members.marketingOptIn }).from(schema.members).where(eq(schema.members.id, id));
    expect(afterPrefs!.optIn, "their own email preference is saved").toBe(true);

    const listingRoute = await import("../../src/pages/api/welcome/listing.js");
    const { LISTING_OPT_IN_FIELD, LISTING_SUBMITTED_FIELD } = await import("../../src/lib/onboarding-steps.js");
    const listingRes = await post(listingRoute, "/api/welcome/listing", actor, { mode: "welcome", [LISTING_SUBMITTED_FIELD]: "1", [LISTING_OPT_IN_FIELD]: "0" });
    expect(listingRes.status).toBe(303);
    expect(listingRes.headers.get("location")).not.toContain("error");
  });

  it("a browser form post that is still refused lands on the set-up page, never a JSON page", () => {
    const mw = readFileSync(fileURLToPath(new URL("../../src/middleware.ts", import.meta.url)), "utf8");
    const gate = mw.slice(mw.indexOf("staffApiNeedsTwoFactor(member.id"));
    expect(gate).toMatch(/sec-fetch-mode"\) === "navigate"[\s\S]{0,200}location: "\/admin\/set-up-two-factor"/);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as fsMod from "node:fs";
import * as urlMod from "node:url";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Staff two-factor is a POLICY, and a policy is only as strong as the layer it's
// enforced at. It was enforced on the admin page shell alone — but the admin is a
// client-side SPA, so the shell holds no data and every member record actually
// arrives over /api/**. An unenrolled staff session could read the whole membership
// through the API while the UI politely redirected it to the enrolment screen.
//
// These pin the enforcement where the data is, and pin the two exemptions that stop
// a requirement from becoming a lockout.
describe.skipIf(!hasDb)("staff two-factor is enforced on the API, not just the page", () => {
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

  const aPerson = async (role: "superadmin" | "events_admin" | "member") => {
    const [m] = await db.insert(schema.members).values({ email: `${role}@example.com`, firstName: "Test", lastName: "Person" }).returning();
    return m!;
  };

  it("REFUSES an API call from a staff account that hasn't enrolled", async () => {
    const m = await aPerson("superadmin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/members")).toBe(true);
    // Not just superadmin — every staff role holds member PII.
    expect(await tf.staffApiNeedsTwoFactor(m.id, "events_admin", "/api/events")).toBe(true);
  });

  it("still lets them reach enrolment and sign-out", async () => {
    // A requirement you can't comply with, and can't sign out of, is a lockout.
    // The path here MUST be the route the sign-out forms actually post to — the
    // first version of this test asserted "/api/logout", a route that doesn't
    // exist, and stayed green while the real /api/auth/logout was locked out.
    const m = await aPerson("superadmin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/account/2fa")).toBe(false);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/auth/logout")).toBe(false);
  });

  it("the exempted sign-out path is the one the UI actually posts to", () => {
    // Pins the exemption to the LIVE routes and forms, so a renamed route or a
    // phantom path fails here instead of locking staff in.
    const { readFileSync, existsSync } = fsMod;
    const { fileURLToPath } = urlMod;
    const at = (rel: string) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
    expect(existsSync(at("src/pages/api/auth/logout.ts"))).toBe(true);
    const shell = readFileSync(at("src/admin/Shell.tsx"), "utf8");
    expect(shell).toContain('action="/api/auth/logout"');
  });

  it("prefixes match on segment boundaries, not raw startsWith", async () => {
    // "/api/auth/logout-everywhere" must NOT ride the sign-out exemption.
    const m = await aPerson("superadmin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/auth/logout-everywhere")).toBe(true);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/healthz-detailed")).toBe(true);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/account/2fa/confirm")).toBe(false);
  });

  it("does NOT block ordinary members — they're not staff", async () => {
    const m = await aPerson("member");
    expect(await tf.staffApiNeedsTwoFactor(m.id, { role: "member" }, "/api/members")).toBe(false);
  });

  it("does NOT block pages, only the API", async () => {
    // Staff are members too; fencing them off the member-facing site would be wrong,
    // and the admin PAGE wants a redirect to enrolment rather than a JSON 403.
    const m = await aPerson("superadmin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/account/details")).toBe(false);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/admin/people")).toBe(false);
  });

  it("🛑 does NOT break the member-facing site they are also a member of", async () => {
    // The gate is API-only so staff aren't fenced out of the member site — but
    // the member site LOADS OVER THE API, so refusing every /api/** call would
    // fence them out anyway, silently: a staff member without 2FA would open
    // her own account page to a broken image where her photo should be, and
    // her details, email preferences, work locations and accreditation would
    // fail the same way without saying so.
    const m = await aPerson("superadmin");
    for (const own of [
      "/api/account/details",
      "/api/account/email-prefs",
      // Their practice addresses save through /api/account/profile now — the
      // page is one form, so there is no separate work-locations route to exempt.
      "/api/account/profile",
      "/api/account/accreditation",
      "/api/account/password",
    ]) {
      expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", own), `${own} is their own record`).toBe(false);
    }
    // Their own headshot, matched against their id — not the shape of the path.
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", `/api/members/${m.id}/photo`)).toBe(false);
  });

  it("🛑 but the ADMIN surface stays shut, including somebody else's photo", async () => {
    // The exemption is one object belonging to the requester. If it matched by
    // shape instead of by id it would hand an unenrolled staff account every
    // member's headshot, which is exactly the PII this gate exists for.
    const m = await aPerson("superadmin");
    const other = await aPerson("events_admin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", `/api/members/${other.id}/photo`)).toBe(true);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", `/api/members/${m.id}`)).toBe(true);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", `/api/members/${m.id}/export`)).toBe(true);
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/campaigns")).toBe(true);
  });

  it("stops refusing once they've actually enrolled", async () => {
    const m = await aPerson("superadmin");
    await db.insert(schema.memberTwoFactor).values({ memberId: m.id, secret: "stub", confirmedAt: new Date() });
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/members")).toBe(false);
  });

  it("is off entirely while the flag isn't set", async () => {
    // The e2e suite runs the prod build without the flag, so the seeded admin isn't
    // fenced out of it.
    vi.stubEnv("STAFF_2FA_REQUIRED", "");
    const m = await aPerson("superadmin");
    expect(await tf.staffApiNeedsTwoFactor(m.id, "superadmin", "/api/members")).toBe(false);
  });

  it("middleware actually calls the policy", () => {
    // The rule above is worthless if nothing invokes it on the request path, and a
    // service test can't see the wiring — middleware.ts imports `astro:middleware`,
    // which doesn't resolve outside an Astro build.
    const mw = readFileSync(fileURLToPath(new URL("../../src/middleware.ts", import.meta.url)), "utf8");
    expect(mw).toContain("staffApiNeedsTwoFactor");
  });
});

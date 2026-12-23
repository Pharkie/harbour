import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * Setting a password from a welcome link signs the member straight in and opens
 * two-factor set-up, staff included: an account with no second
 * factor has nothing for the link to get round, since the password just chosen
 * signs them in at the form anyway. It must not sign in an account with
 * two-factor ALREADY on: the link proves only the mailbox, and the second
 * factor is there for exactly the day the mailbox is somebody else's.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a welcome link's sign-in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let tokens: typeof import("../../src/services/password-reset.js");
  let route: typeof import("../../src/pages/api/auth/reset-password.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    tokens = await import("../../src/services/password-reset.js");
    route = await import("../../src/pages/api/auth/reset-password.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  const person = async (email: string) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Iris", lastName: "Mendel" }).returning({ id: schema.members.id });
    return m!.id;
  };

  /** POST the set-password form for a fresh welcome link; what comes back is
   *  where it sends them and whether a session cookie was set. */
  const setPassword = async (memberId: string, kind: "welcome" | "set-password" = "welcome") => {
    const path = kind === "welcome" ? (await tokens.issueWelcomeToken(memberId)).path : await tokens.issueSetPasswordToken(memberId);
    const token = path.split("/").pop()!;
    const body = new FormData();
    body.set("token", token);
    body.set("next", "a long enough passphrase 7");
    body.set("confirm", "a long enough passphrase 7");
    body.set("from", "welcome");
    const set: string[] = [];
    const res = await route.POST({
      request: new Request("http://localhost/api/auth/reset-password", { method: "POST", body }),
      url: new URL("http://localhost/api/auth/reset-password"),
      redirect: (to: string, status: number) => new Response(null, { status, headers: { location: to } }),
      cookies: { set: (name: string) => set.push(name) },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    return { location: res.headers.get("location"), cookies: set.filter((n) => n !== "harbour_device") };
  };

  it("a set-password link (a joiner's first password) says the password is set, not reset", async () => {
    const id = await person("new-joiner@example.org");
    expect(await setPassword(id, "set-password")).toEqual({ location: "/sign-in?reset=set", cookies: [] });
  });

  it("signs a plain member straight in, to two-factor set-up", async () => {
    const id = await person("plain-member@example.org");
    expect(await setPassword(id)).toEqual({ location: "/welcome/two-factor", cookies: ["harbour_session"] });
  });

  it("sends an account with two-factor on to sign in, with no session", async () => {
    const id = await person("two-factor-member@example.org");
    await db.insert(schema.memberTwoFactor).values({ memberId: id, secret: "JBSWY3DPEHPK3PXP", confirmedAt: new Date() });
    expect(await setPassword(id)).toEqual({ location: `/sign-in?reset=set&next=${encodeURIComponent("/welcome/step/welcome")}`, cookies: [] });
  });

  it("signs a staff account without two-factor in, to two-factor set-up, and audits it as a staff sign-in", async () => {
    const id = await person("treasurer@example.org");
    await db.insert(schema.memberRoles).values({ memberId: id, role: "treasurer" });
    expect(await setPassword(id)).toEqual({ location: "/welcome/two-factor", cookies: ["harbour_session"] });
    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
    expect(rows.map((r) => r.action)).toContain("auth.staff_signed_in");
  });

  it("🛑 keeps a staff account on two-factor set-up until it has enrolled, when the requirement is on", async () => {
    const tf = await import("../../src/services/two-factor.js");
    const id = await person("registrar@example.org");
    await db.insert(schema.memberRoles).values({ memberId: id, role: "registration_admin" });
    const who = { id, role: "registration_admin" as const, roles: ["registration_admin" as const] };
    vi.stubEnv("STAFF_2FA_REQUIRED", "true");
    expect(await tf.mustSetUpTwoFactor(id, who)).toBe(true);
    expect(await tf.mustSetUpTwoFactor(id, { role: "member" as const }), "a plain member may skip").toBe(false);
    await db.insert(schema.memberTwoFactor).values({ memberId: id, secret: "JBSWY3DPEHPK3PXP", confirmedAt: new Date() });
    expect(await tf.mustSetUpTwoFactor(id, who), "enrolled: on to the steps").toBe(false);
    vi.unstubAllEnvs();
  });
});

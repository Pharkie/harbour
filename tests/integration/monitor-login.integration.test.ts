import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The monitor's sign-in (src/services/monitor-login.ts). It signs in, and it
// is invisible to the Society: no member count, no Find a Therapist, no
// consenting audience, no report. And the one-off never sets a password on
// somebody else's record. Needs a real Postgres.

// Read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async (_key: string, _to: string | string[], _opts: { vars?: Record<string, string> }) => ({
    result: { ok: true as const },
    subject: "s",
    text: "t",
    html: "<p>t</p>",
  })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

const hasDb = await testDbAvailable();
const PASSWORD = "a long monitor password 1";

describe.skipIf(!hasDb)("the monitor's sign-in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/monitor-login.js");
  let auth: typeof import("../../src/services/auth.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/monitor-login.js");
    auth = await import("../../src/services/auth.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sendSystemEmail.mockClear();
  });

  it("creates a contact that signs in with the password, and sets a new one on a second run", async () => {
    const made = await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    expect(made).toMatchObject({ ok: true, created: true });
    const who = await auth.findLoginMember(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    expect(who?.roles ?? []).toEqual([]);

    const [m] = await db.select().from(schema.members).where(eq(schema.members.email, svc.MONITOR_LOGIN_EMAIL));
    expect(m).toMatchObject({ fullName: svc.MONITOR_LOGIN_NAME, filingState: "contact", marketingOptIn: false, directoryOptIn: false });

    const again = await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, `${PASSWORD} rotated`);
    expect(again).toMatchObject({ ok: true, created: false });
    expect(await auth.findLoginMember(svc.MONITOR_LOGIN_EMAIL, PASSWORD)).toBeNull();
    expect(await auth.findLoginMember(svc.MONITOR_LOGIN_EMAIL, `${PASSWORD} rotated`)).not.toBeNull();
  });

  it("tells every superadmin its password was set, by the script or any other way", async () => {
    const [boss] = await db.insert(schema.members).values({ email: "boss@example.org", firstName: "B", lastName: "Oss" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: boss!.id, role: "superadmin" });
    const made = await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    const id = made.ok ? made.memberId : "";
    // Sent before it returns: the script exits straight after.
    expect(sendSystemEmail.mock.calls.map((c) => [c[1], c[2].vars!.what])).toEqual([["boss@example.org", "The password of the monitor’s sign-in was set by the command-line script."]]);

    const { staffChangeWording } = await import("../../src/services/staff-change-notice.js");
    const row = { action: "auth.password_set", actorLabel: svc.MONITOR_LOGIN_NAME, subjectId: id, subjectLabel: null };
    expect((await staffChangeWording({ ...row, detail: { via: "account" } }))?.what).toBe("The password of the monitor’s sign-in was set from its own account.");
    expect((await staffChangeWording({ ...row, detail: { via: "reset-link" } }))?.what).toBe("The password of the monitor’s sign-in was set through a password link.");
  });

  it("is in no member count, no Find a Therapist, no consenting audience and no report", async () => {
    const { activeMemberCount } = await import("../../src/services/members-list.js");
    const { listedTherapistCount, loadDirectoryPopulation } = await import("../../src/services/directory.js");
    const { consentingPeople } = await import("../../src/services/campaigns-audience.js");
    const { reportsOverview } = await import("../../src/services/reports.js");
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: staff!.id, role: "superadmin" });
    const actor = { id: staff!.id, role: "superadmin" as const, roles: ["superadmin" as const] };

    const before = { members: await activeMemberCount(), listed: await listedTherapistCount(), reports: await reportsOverview(actor) };
    const made = await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    expect(made.ok).toBe(true);
    const id = made.ok ? made.memberId : "";

    expect(await activeMemberCount()).toBe(before.members);
    expect(await listedTherapistCount()).toBe(before.listed);
    expect((await loadDirectoryPopulation()).map((e) => e.id)).not.toContain(id);
    expect((await consentingPeople()).map((p) => p.id)).not.toContain(id);
    expect(await reportsOverview(actor)).toEqual(before.reports);
  });

  it("never sets a password on a person who holds a membership or a staff role", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [member] = await db.insert(schema.members).values({ email: "member@example.org", firstName: "Harbour", lastName: "monitor", fullName: "Harbour monitor" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: member!.id, tierId: tier!.id, status: "active" });
    expect(await svc.setMonitorLogin("member@example.org", PASSWORD)).toEqual({ ok: false, reason: "the person at that address has a membership" });

    const [staff] = await db.insert(schema.members).values({ email: "staff@example.org", firstName: "S", lastName: "Taff", fullName: "Harbour monitor" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: staff!.id, role: "superadmin" });
    expect(await svc.setMonitorLogin("staff@example.org", PASSWORD)).toEqual({ ok: false, reason: "the person at that address holds a staff role" });

    await db.insert(schema.members).values({ email: "someone@example.org", firstName: "Some", lastName: "One", fullName: "Some One" });
    expect((await svc.setMonitorLogin("someone@example.org", PASSWORD)).ok).toBe(false);

    const creds = await db.select().from(schema.authCredentials);
    expect(creds).toEqual([]);
  });

  it("records the password as set by the box one-off, never by an email link, and ends earlier sessions", async () => {
    await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    const who = await auth.findLoginMember(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    const { token } = await auth.createSession(who!.id);
    await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, `${PASSWORD} rotated`);
    expect(await auth.validateSessionToken(token)).toBeNull();

    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "auth.password_set"));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.actorId).toBeNull();
      expect(r.actorLabel).toContain("scripts/ops/monitor-login.ts");
      expect(r.detail).toMatchObject({ via: "monitor-login" });
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
    }
  });

  it("is left out of the membership export", async () => {
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: staff!.id, role: "superadmin" });
    await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    const { exportPortableDatabase } = await import("../../src/services/portable-export.js");
    const file = await exportPortableDatabase({ id: staff!.id, role: "superadmin" }, {}, new Date("2026-11-18T10:00:00Z"));
    const { unzipToText } = await import("./zip-read.js");
    const files = unzipToText(file.bytes);
    expect(files["members.csv"]).toContain("office@example.org");
    for (const [name, text] of Object.entries(files)) expect(text, name).not.toContain(svc.MONITOR_LOGIN_EMAIL);
  });

  it("refuses a password the app would refuse a member", async () => {
    expect(await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, "short")).toMatchObject({ ok: false });
    expect(await svc.monitorLoginState(svc.MONITOR_LOGIN_EMAIL)).toEqual({ kind: "absent" });
  });

  it("removal at cut-over archives it, and it can no longer sign in", async () => {
    await svc.setMonitorLogin(svc.MONITOR_LOGIN_EMAIL, PASSWORD);
    expect(await svc.removeMonitorLogin(svc.MONITOR_LOGIN_EMAIL)).toMatchObject({ ok: true });
    expect(await auth.findLoginMember(svc.MONITOR_LOGIN_EMAIL, PASSWORD)).toBeNull();
  });
});

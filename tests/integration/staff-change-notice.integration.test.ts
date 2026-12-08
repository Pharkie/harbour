import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async (_key: string, _to: string | string[], _opts: { vars?: Record<string, string>; ctaUrl?: string | null }) => ({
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

// Every superadmin is emailed when staff access changes or the data is exported.
// The email is hooked into the audit write itself, so these go through
// recordAudit / recordAuditIn and the services that call them.
describe.skipIf(!hasDb)("staff change notice (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let audit: typeof import("../../src/services/audit.js");
  let notice: typeof import("../../src/services/staff-change-notice.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const second = { id: "00000000-0000-0000-0000-0000000000a2", role: "superadmin" as const };
  const staffer = "00000000-0000-0000-0000-0000000000b1";
  const plain = "00000000-0000-0000-0000-0000000000b2";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    audit = await import("../../src/services/audit.js");
    notice = await import("../../src/services/staff-change-notice.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sendSystemEmail.mockClear();
    await db.insert(schema.members).values([
      { id: admin.id, email: "first@example.org", firstName: "Aud", lastName: "Itor" },
      { id: second.id, email: "second@example.org", firstName: "Sec", lastName: "Ond" },
      { id: staffer, email: "staffer@example.org", firstName: "Ste", lastName: "Ffer" },
      { id: plain, email: "plain@example.org", firstName: "Pla", lastName: "In" },
    ]);
    await grantRoles(admin.id, ["superadmin"]);
    await grantRoles(second.id, ["superadmin"]);
    await grantRoles(staffer, ["events_admin"]);
  });

  const sent = () => sendSystemEmail.mock.calls.map((c) => ({ key: c[0], to: c[1], vars: c[2].vars!, ctaUrl: c[2].ctaUrl }));
  const one = async () => {
    await vi.waitFor(() => expect(sendSystemEmail).toHaveBeenCalledTimes(1), { timeout: 8000 });
    return sent()[0]!;
  };
  const none = async () => {
    await new Promise((r) => setTimeout(r, 400));
    expect(sendSystemEmail).not.toHaveBeenCalled();
  };

  it("emails every superadmin, the actor included, when a staff role changes", async () => {
    await audit.recordAudit({ actor: admin, action: "member.role_changed", subjectId: staffer, subjectLabel: "Ste Ffer", detail: { from: "member", to: ["events_admin"] } });
    const m = await one();
    expect(m.key).toBe("staff-change-notice");
    expect([...(m.to as string[])].sort()).toEqual(["first@example.org", "second@example.org"]);
    expect(m.vars.what).toBe("Aud Itor changed the roles of Ste Ffer: from Member to Events admin.");
    expect(m.vars.when).toMatch(/2\d{3}/);
    expect(m.ctaUrl).toMatch(/\/admin\/reports\/activity$/);
  });

  it("emails when a staff member's two-factor is reset, once the change has committed", async () => {
    const { adminResetTwoFactor } = await import("../../src/services/two-factor.js");
    await adminResetTwoFactor(admin, staffer);
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor reset two-factor sign-in for Ste Ffer.");
  });

  it("does not announce a two-factor reset that rolled back", async () => {
    await expect(
      db.transaction(async (tx) => {
        await audit.recordAuditIn(tx, { actor: admin, action: "member.2fa_reset", subjectId: staffer });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await vi.waitFor(() => undefined, { timeout: 100 });
    await new Promise((r) => setTimeout(r, 3600));
    expect(sendSystemEmail).not.toHaveBeenCalled();
  }, 10000);

  it("says nothing about a two-factor reset or password link for a person with no staff role", async () => {
    await audit.recordAudit({ actor: admin, action: "member.2fa_reset", subjectId: plain });
    await audit.recordAudit({ actor: admin, action: "member.password_reset_link", subjectId: plain, detail: { route: "send", emailed: true } });
    await none();
  });

  it("emails when an admin issues a staff member a password link, never naming the link", async () => {
    await audit.recordAudit({ actor: admin, action: "member.password_reset_link", subjectId: staffer, subjectLabel: "reset link emailed to staffer@example.org", detail: { route: "send", emailed: true } });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor emailed a password link to Ste Ffer.");
    expect(JSON.stringify(m)).not.toContain("staffer@example.org");
  });

  it("emails when a staff member's password is set by someone else, not for their own change", async () => {
    await audit.recordAudit({ actor: { id: staffer, role: "member" }, action: "auth.password_set", subjectId: staffer, detail: { via: "account" } });
    await none();
    await audit.recordAudit({ actor: { id: staffer, role: "member" }, action: "auth.password_set", subjectId: staffer, detail: { via: "reset-link", firstPassword: false } });
    const m = await one();
    expect(m.vars.what).toBe("The password of Ste Ffer was set through a password link.");
  });

  it("emails on a database export without any of its contents", async () => {
    await audit.recordAudit({ actor: admin, action: "export.database", subjectLabel: "4 people", detail: { includeConfidential: true, counts: { people: 4 } } });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor downloaded the full export of people and records.");
    expect(m.vars.headline).toBe("Full data export downloaded");
  });

  it("emails on a people export, with a count and no names", async () => {
    await audit.recordAudit({ actor: admin, action: "export.people", detail: { count: 12, requested: 12 } });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor exported the people list (12 people).");
  });

  it("never fails the action it reports on when the email breaks", async () => {
    sendSystemEmail.mockRejectedValueOnce(new Error("ses down"));
    await expect(audit.recordAudit({ actor: admin, action: "export.database", detail: {} })).resolves.toBeUndefined();
    await vi.waitFor(() => expect(sendSystemEmail).toHaveBeenCalled());
    const rows = await db.select().from(schema.auditLog);
    expect(rows.some((r) => r.action === "export.database")).toBe(true);
  });

  it("sends nothing for an action that is not on the list", async () => {
    await audit.recordAudit({ actor: admin, action: "member.profile_updated", subjectId: plain });
    await none();
    expect(notice.isStaffChangeAction("member.profile_updated")).toBe(false);
  });
});

import { eq } from "drizzle-orm";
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

const { runReport } = vi.hoisted(() => ({ runReport: vi.fn() }));
vi.mock("../../src/services/reports.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/services/reports.js")>()), runReport }));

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

  const sent = () => sendSystemEmail.mock.calls.map((c) => ({ key: c[0], to: c[1] as string, vars: c[2].vars!, ctaUrl: c[2].ctaUrl }));
  /** One notice, sent once to each of `n` people: the same words, one message each. */
  const notices = async (n = 2) => {
    await vi.waitFor(() => expect(sendSystemEmail).toHaveBeenCalledTimes(n), { timeout: 8000 });
    const all = sent();
    expect(new Set(all.map((m) => m.vars.what)).size).toBe(1);
    return { ...all[0]!, to: all.map((m) => m.to).sort() };
  };
  const one = () => notices(2);
  const none = async () => {
    await new Promise((r) => setTimeout(r, 400));
    expect(sendSystemEmail).not.toHaveBeenCalled();
  };

  it("emails every superadmin, the actor included, when a staff role changes", async () => {
    await audit.recordAudit({ actor: admin, action: "member.role_changed", subjectId: staffer, subjectLabel: "Ste Ffer", detail: { from: "member", to: ["events_admin"] } });
    const m = await one();
    expect(m.key).toBe("staff-change-notice");
    expect(m.to).toEqual(["first@example.org", "second@example.org"]);
    expect(m.vars.what).toBe("Aud Itor changed the roles of Ste Ffer: from Member to Events admin.");
    expect(m.vars.when).toMatch(/2\d{3}/);
    expect(m.ctaUrl).toMatch(/\/admin\/reports\/activity$/);
  });

  it("emails when a staff member's two-factor is reset, as soon as the change has committed (no timer)", async () => {
    const { adminResetTwoFactor } = await import("../../src/services/two-factor.js");
    await adminResetTwoFactor(admin, staffer);
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor reset two-factor sign-in for Ste Ffer.");
  });

  it("announces nothing for a two-factor reset that rolled back", async () => {
    await expect(
      db.transaction(async (tx) => {
        await audit.recordAuditIn(tx, { actor: admin, action: "member.2fa_reset", subjectId: staffer });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await new Promise((r) => setTimeout(r, 500));
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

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
    await new Promise((r) => setTimeout(r, 200));
    const rows = await db.select().from(schema.auditLog);
    expect(rows.some((r) => r.action === "export.database")).toBe(true);
  });

  it("tells a superadmin who loses the role, who is no longer among the superadmins it reaches", async () => {
    await audit.recordAudit({ actor: admin, action: "member.role_changed", subjectId: second.id, subjectLabel: "Sec Ond", detail: { from: ["superadmin"], to: "member" } });
    await db.delete(schema.memberRoles).where(eq(schema.memberRoles.memberId, second.id));
    const m = await notices(2);
    expect(m.to).toEqual(["first@example.org", "second@example.org"]);
    expect(m.vars.what).toBe("Aud Itor changed the roles of Sec Ond: from Superadmin to Member.");
  });

  it("tells a superadmin who is archived, by the role change the archive writes", async () => {
    const { archiveMember } = await import("../../src/services/member-archive.js");
    await archiveMember(admin, second.id);
    const m = await notices(2);
    expect(m.to).toEqual(["first@example.org", "second@example.org"]);
    expect(m.vars.headline).toBe("Staff role changed");
  });

  it("says when a staff member's sign-in email changes, and not for anyone else's", async () => {
    await audit.recordAudit({ actor: admin, action: "member.email_changed", subjectId: plain });
    await none();
    await audit.recordAudit({ actor: admin, action: "member.email_changed", subjectId: staffer });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor changed the sign-in email of Ste Ffer.");
    expect(JSON.stringify(m)).not.toContain("@example.org\"}");
  });

  it("announces a staff member's email change made by staff on the record, after it commits", async () => {
    const { updateMember } = await import("../../src/services/members-update.js");
    await updateMember(admin, staffer, { email: "new-staffer@example.org" });
    // The old address's own notice ("email-changed") goes as well; this is the superadmins'.
    // Both superadmins, and the OLD sign-in address of the person whose email changed.
    await vi.waitFor(() => expect(sent().filter((m) => m.key === "staff-change-notice")).toHaveLength(3), { timeout: 8000 });
    expect(sent().filter((m) => m.key === "staff-change-notice").map((m) => m.to).sort()).toEqual(["first@example.org", "second@example.org", "staffer@example.org"]);
    expect(sent().find((m) => m.key === "staff-change-notice")!.vars.headline).toBe("Staff sign-in email changed");
    expect(sent().some((m) => m.key === "email-changed")).toBe(true);
  });

  it("tells every superadmin when a staff record is erased, and the erased superadmin at their old address", async () => {
    const { eraseMember } = await import("../../src/services/member-erase.js");
    const res = await eraseMember(admin, second.id, "Sec Ond");
    expect(res.ok).toBe(true);
    const m = await notices(2);
    expect(m.to).toEqual(["first@example.org", "second@example.org"]);
    expect(m.vars.what).toBe("Aud Itor erased the record of Sec Ond, who held the roles: Superadmin.");
  });

  it("tells the superadmins when a staff record is merged away", async () => {
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers(admin, plain, staffer, []);
    const m = await one();
    expect(m.vars.headline).toBe("Staff record merged away");
    expect(m.vars.what).toContain("Ste Ffer");
  });

  it("says nothing when a person with no staff role is erased", async () => {
    const { eraseMember } = await import("../../src/services/member-erase.js");
    await eraseMember(admin, plain, "Pla In");
    await none();
  });

  it("tells the old sign-in address too when the member confirms a new one themselves", async () => {
    await audit.recordAudit({ actor: { id: staffer, role: "events_admin" }, action: "member.email_changed", subjectId: staffer, detail: { via: "confirm-link" }, noticeAlsoTo: ["old-staffer@example.org"] });
    await vi.waitFor(() => expect(sendSystemEmail).toHaveBeenCalledTimes(3), { timeout: 8000 });
    expect(sent().map((m) => m.to).sort()).toEqual(["first@example.org", "old-staffer@example.org", "second@example.org"]);
  });

  it("puts no markup of a member's name in the notice: a link in a name is not a link", async () => {
    await db.insert(schema.members).values({ id: "00000000-0000-0000-0000-0000000000b4", email: "evil@example.org", firstName: "[Confirm your sign-in](https://evil.example)", lastName: "<b>x</b>" });
    await grantRoles("00000000-0000-0000-0000-0000000000b4", ["events_admin"]);
    await audit.recordAudit({ actor: admin, action: "member.2fa_reset", subjectId: "00000000-0000-0000-0000-0000000000b4" });
    const m = await one();
    expect(m.vars.what).not.toMatch(/[[\]()<>]/);
    const { inlineText } = await import("../../src/services/email-templates.js");
    expect(inlineText(m.vars.what ?? "")).not.toContain("<a ");
  });

  it("lets no web address or domain through from a name, in the HTML or the plain text", async () => {
    const tricky = [
      ["00000000-0000-0000-0000-0000000000c1", "Security alert sign in at https://harbour-sea.example/login", "x"],
      ["00000000-0000-0000-0000-0000000000c2", "evil.example", "www.evil.example"],
      ["00000000-0000-0000-0000-0000000000c3", "A".repeat(300), ""],
    ] as const;
    const { inlineText } = await import("../../src/services/email-templates.js");
    for (const [id, first, last] of tricky) {
      sendSystemEmail.mockClear();
      await db.insert(schema.members).values({ id, email: `${id}@example.org`, firstName: first, lastName: last });
      await grantRoles(id, ["events_admin"]);
      await audit.recordAudit({ actor: admin, action: "member.2fa_reset", subjectId: id });
      const m = await one();
      const text = m.vars.what ?? "";
      expect(text).not.toMatch(/:\/\/|www\.|[A-Za-z0-9]\.[A-Za-z0-9]/);
      expect(text.length).toBeLessThan(200);
      const html = inlineText(text);
      expect(html).not.toMatch(/<a |href=|:\/\//);
    }
  });

  it("tells the superadmins when an API key is created, rolled, widened or resumed, and when AI access changes", async () => {
    for (const action of ["api_key.created", "api_key.rolled", "api_key.permissions_changed", "api_key.resumed"] as const) {
      sendSystemEmail.mockClear();
      await audit.recordAudit({ actor: admin, action, subjectId: admin.id, detail: { key: "Claude (see https://evil.example)" } });
      const m = await one();
      expect(m.vars.headline).toMatch(/^API key /);
      expect(m.vars.what).toContain("Aud Itor");
      expect(m.vars.what).not.toMatch(/:\/\/|evil\.example/);
    }
    sendSystemEmail.mockClear();
    await audit.recordAudit({ actor: admin, action: "member.ai_access_changed", subjectId: staffer, detail: { on: true } });
    expect((await one()).vars.what).toBe("Aud Itor turned AI agent access on for Ste Ffer.");
  });

  it("tells the superadmins when member data leaves in any of the other exports", async () => {
    for (const action of ["export.gift_aid_schedule", "export.campaign_recipients", "export.payments", "export.event_attendees", "export.event_catering", "export.event_feedback", "export.event_proposals"] as const) {
      sendSystemEmail.mockClear();
      await audit.recordAudit({ actor: admin, action, subjectLabel: "A talk", detail: { rows: 7 } });
      const m = await one();
      expect(m.vars.headline).toBe("Member data exported");
      expect(m.vars.what).toMatch(/^Aud Itor exported .* \(A talk\), 7 rows\.$/);
    }
  });

  it("an actor with no name is named as a record with no name in the notice, while the trail keeps its label", async () => {
    const nameless = "00000000-0000-0000-0000-0000000000b5";
    await db.insert(schema.members).values({ id: nameless, email: "nameless-actor@example.org", firstName: "", lastName: "" });
    await grantRoles(nameless, ["superadmin"]);
    await audit.recordAudit({ actor: { id: nameless, role: "superadmin" }, action: "export.database", detail: {} });
    await vi.waitFor(() => expect(sendSystemEmail).toHaveBeenCalled(), { timeout: 8000 });
    expect(sent()[0]!.vars.what).toBe("a record with no name downloaded the full export of people and records.");
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.database"));
    expect(row!.actorLabel).toBe("nameless-actor@example.org");
  });

  it("logs one line when EMAIL_ONLY_TO holds a notice back", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sendSystemEmail.mockResolvedValue({ result: { ok: true as const, messageId: "", withheld: true as const } as never, subject: "s", text: "t", html: "h" });
    await audit.recordAudit({ actor: admin, action: "export.database", detail: {} });
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes("held by EMAIL_ONLY_TO"))).toBe(true));
    err.mockRestore();
  });

  it("an admin CSV download of a report that names people notifies, through the route; a report of events does not", async () => {
    const { GET } = await import("../../src/pages/api/reports/[key].js");
    const run = async (key: string) => {
      const url = new URL(`https://harbour.test/api/reports/${key}?format=csv`);
      return (GET as unknown as (c: unknown) => Promise<Response>)({ params: { key }, url, request: new Request(url), locals: { actor: admin } });
    };
    runReport.mockResolvedValueOnce({ key: "events", title: "t", columns: [{ key: "a", label: "A" }], rows: [{ cells: ["x"], drill: { to: "event", params: { id: "e1" } } }] });
    expect((await run("events")).status).toBe(200);
    await none();
    runReport.mockResolvedValueOnce({ key: "renewals-due", title: "t", columns: [{ key: "a", label: "A" }], rows: [{ cells: ["x"], drill: { to: "member", params: { id: plain } } }, { cells: ["y"], drill: { to: "event", params: { id: "e1" } } }] });
    expect((await run("renewals-due")).status).toBe(200);
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor ran the renewals-due report, which names 1 person.");
  });

  it("notifies for the postal list, and for a report only when it names people", async () => {
    await audit.recordAudit({ actor: admin, action: "export.postal_list", detail: { rows: 40, withoutAddress: 2 } });
    expect((await one()).vars.what).toBe("Aud Itor exported the postal list (40 people).");
    sendSystemEmail.mockClear();
    await audit.recordAudit({ actor: admin, action: "export.report", detail: { report: "sales", rows: 12, people: 0 } });
    await none();
    await audit.recordAudit({ actor: admin, action: "export.report", detail: { report: "members", rows: 12, people: 12 } });
    expect((await one()).vars.headline).toBe("Report naming people run");
  });

  it("does not say a password link was made when it was never sent", async () => {
    await audit.recordAudit({ actor: admin, action: "member.password_reset_link", subjectId: staffer, detail: { route: "send", emailed: false } });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor tried to email a password link to Ste Ffer, and it was not sent.");
  });

  it("never puts an address in the notice for a record with no name", async () => {
    await db.insert(schema.members).values({ id: "00000000-0000-0000-0000-0000000000b3", email: "nameless@example.org", firstName: "", lastName: "" });
    await grantRoles("00000000-0000-0000-0000-0000000000b3", ["events_admin"]);
    await audit.recordAudit({ actor: admin, action: "member.2fa_reset", subjectId: "00000000-0000-0000-0000-0000000000b3" });
    const m = await one();
    expect(m.vars.what).toBe("Aud Itor reset two-factor sign-in for a record with no name.");
  });

  it("logs a send that went nowhere as one line, whatever the reason", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sendSystemEmail.mockResolvedValue({ result: { ok: false as never, reason: "not_configured" } as never, subject: "s", text: "t", html: "h" });
    await audit.recordAudit({ actor: admin, action: "export.database", detail: {} });
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes("not sent") && String(c[0]).includes("not_configured"))).toBe(true));
    err.mockRestore();
  });

  it("has a wording nobody can change: no override is saved and a stored one is ignored", async () => {
    const { setSystemEmailOverride, systemEmailCopy } = await import("../../src/services/system-emails.js");
    await expect(setSystemEmailOverride(admin, "staff-change-notice", { body: "All is well." })).rejects.toThrow(/fixed/);
    await db.insert(schema.systemEmailOverrides).values({ key: "staff-change-notice", body: "All is well." });
    expect((await systemEmailCopy("staff-change-notice", { what: "X did Y." })).body).toContain("X did Y.");
  });

  it("sends nothing for an action that is not on the list", async () => {
    await audit.recordAudit({ actor: admin, action: "member.profile_updated", subjectId: plain });
    await none();
    expect(notice.isStaffChangeAction("member.profile_updated")).toBe(false);
  });
});

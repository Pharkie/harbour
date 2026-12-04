import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The staff-action trail. It answers "who changed this member's record, and
// when", the question a member complaint or an ICO enquiry asks.
describe.skipIf(!hasDb)("staff audit trail (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let audit: typeof import("../../src/services/audit.js");
  let members: typeof import("../../src/services/members.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const eventsAdmin = { id: "00000000-0000-0000-0000-0000000000a2", role: "events_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    audit = await import("../../src/services/audit.js");
    members = await import("../../src/services/members.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "auditor@example.com", firstName: "Aud", lastName: "Itor" });
  });

  /** A person in the People list. Every non-deleted person is listed, and the
   *  export matches the list, so a bare record is enough. */
  const aMember = async (email = "subject@example.com") => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Sub", lastName: "Ject" }).returning();
    return m!;
  };
  /** One person's entries, newest first, read through the Activity screen's own service. */
  const trailOf = async (memberId: string) => (await audit.auditPage(admin)).entries.filter((e) => e.subjectId === memberId);

  it("names the actor, so the entry stands alone", async () => {
    const m = await aMember();
    await audit.recordAudit({ actor: admin, action: "member.profile_updated", subjectId: m.id, detail: { fields: ["email"] } });

    const [entry] = await trailOf(m.id);
    expect(entry!.actorLabel).toBe("Aud Itor");
    expect(entry!.actionLabel).toBe("Profile edited");
    expect(entry!.detail).toEqual({ fields: ["email"] });
  });

  it("SURVIVES the actor being erased", async () => {
    // An audit trail that erases itself when someone leaves isn't an audit trail —
    // hence the denormalised label beside the nullable FK.
    const m = await aMember();
    await audit.recordAudit({ actor: admin, action: "member.role_changed", subjectId: m.id, detail: { from: "member", to: "superadmin" } });
    await db.delete(schema.members).where(eq(schema.members.id, admin.id));

    // Read as another superadmin — the entry must still say who did it.
    const other = { id: null as unknown as string, role: "superadmin" as const };
    const [entry] = (await audit.auditPage(other)).entries;
    expect(entry!.actorLabel).toBe("Aud Itor");
    expect(entry!.action).toBe("member.role_changed");
  });

  it("records a role change automatically, with what it changed from and to", async () => {
    // The single most consequential change in the admin: it hands someone access to
    // every member's data.
    const m = await aMember();
    await members.setMemberRole(admin, m.id, "events_admin");

    const [entry] = await trailOf(m.id);
    expect(entry!.action).toBe("member.role_changed");
    expect(entry!.detail).toMatchObject({ from: "member", to: ["events_admin"] });
  });

  it("records WHICH FIELDS a profile edit touched, not their values", async () => {
    // Copying personal data into a second table would mean erasure has two places
    // to reach, for no gain: "who touched this and what kind of thing" is the
    // question, not "what was the old phone number".
    const m = await aMember();
    await members.updateMember(admin, m.id, { registeredWith: [{ body: "UKCP", number: "2011166432" }] });

    const entries = await trailOf(m.id);
    const edit = entries.find((e) => e.action === "member.profile_updated");
    expect(edit).toBeDefined();
    expect(JSON.stringify(edit!.detail)).not.toContain("UKCP");
    expect(JSON.stringify(edit!.detail)).not.toContain("2011166432");
    expect((edit!.detail as { fields: string[] }).fields).toContain("registeredWith");
  });

  it("never throws — a failed audit must not roll back the action it describes", async () => {
    // A tier change that fails because LOGGING failed is worse for the member than
    // a missing log line.
    await expect(
      audit.recordAudit({ actor: admin, action: "member.profile_updated", subjectId: "not-a-uuid" }),
    ).resolves.toBeUndefined();
  });

  it("an export is recorded by the SERVER that produced the file", async () => {
    // The server produces the file, so the bytes and the audit entry are one
    // operation and "who exported the membership" has a firm answer.
    const exports = await import("../../src/services/exports.js");
    const m = await aMember();

    const res = await exports.exportPeople(admin, [m.id]);
    expect(res.count).toBe(1);
    expect(res.csv).toContain("subject@example.com");

    const [entry] = (await audit.auditPage(admin)).entries;
    expect(entry!.action).toBe("export.people");
    expect(entry!.detail).toMatchObject({ count: 1 });
  });

  it("exporting the register needs people:WRITE, not just read", async () => {
    // Taking the membership out of the building is a bigger act than looking at it.
    const exports = await import("../../src/services/exports.js");
    const m = await aMember();
    await expect(exports.exportPeople(eventsAdmin, [m.id])).rejects.toThrow();
  });

  it("neutralises formula-leading cells in the export", async () => {
    // Names are user-supplied; a cell starting =,+,-,@ executes when the CSV opens
    // in Excel.
    const exports = await import("../../src/services/exports.js");
    const [evil] = await db
      .insert(schema.members)
      .values({ email: "evil@example.com", firstName: "=cmd|'/c calc'!A1", lastName: "Test" })
      .returning();
    const res = await exports.exportPeople(admin, [evil!.id]);
    expect(res.csv).toContain("'=cmd");
  });

  it("is readable only by roles that can already reach the data", async () => {
    // The everything-view needs settings:write.
    await expect(audit.auditPage(eventsAdmin)).rejects.toThrow();
  });

  // ── Paging and the filter rail ────────────────────────────────────────────

  /** n export entries, so a page boundary can be crossed without inventing
   *  fifty members. Written one at a time so `created_at` orders them. */
  const manyEntries = async (n: number, action: Parameters<typeof audit.recordAudit>[0]["action"] = "export.people") => {
    for (let i = 0; i < n; i++) await audit.recordAudit({ actor: admin, action, detail: { i } });
  };

  it("pages at the database, and says how many there are in total", async () => {
    await manyEntries(30);

    const first = await audit.auditPage(admin);
    expect(first.entries).toHaveLength(audit.AUDIT_PAGE_SIZE);
    expect(first.total).toBe(30);
    expect(first.page).toBe(0);

    const second = await audit.auditPage(admin, { page: 1 });
    expect(second.entries).toHaveLength(30 - audit.AUDIT_PAGE_SIZE);
    expect(second.total).toBe(30);

    // No row appears twice and none is skipped — the reason the query orders by
    // `id` as well as by the timestamp these 30 share to the millisecond.
    const ids = new Set([...first.entries, ...second.entries].map((e) => e.id));
    expect(ids.size).toBe(30);
  });

  it("filters by KIND, which groups the verbs a reader actually asks about", async () => {
    const m = await aMember();
    await audit.recordAudit({ actor: admin, action: "export.people", detail: { count: 1 } });
    await audit.recordAudit({ actor: admin, action: "member.role_changed", subjectId: m.id });
    await audit.recordAudit({ actor: admin, action: "auth.staff_signed_in" });

    const exports = await audit.auditPage(admin, { kinds: ["exports"] });
    expect(exports.total).toBe(1);
    expect(exports.entries[0]!.action).toBe("export.people");

    // Two kinds at once is a union, as every other facet rail here behaves.
    const both = await audit.auditPage(admin, { kinds: ["exports", "staff_roles"] });
    expect(both.total).toBe(2);
  });
  it("names a page's ids from their records, and leaves a gone record unnamed", async () => {
    const [camp] = await db.insert(schema.emailCampaigns).values({ subject: "Autumn news" }).returning();
    const [folder] = await db.insert(schema.siteFolders).values({ name: "Accounts" }).returning();
    const gone = "00000000-0000-4000-8000-000000000001";
    await audit.recordAudit({ actor: admin, action: "campaign.paused", subjectLabel: "Autumn news", detail: { campaignId: camp!.id } });
    await audit.recordAudit({ actor: admin, action: "website.folder_created", subjectLabel: "2024", detail: { folderId: gone, parentId: folder!.id } });

    const entries = (await audit.auditPage(admin)).entries;
    expect(entries.find((e) => e.action === "campaign.paused")!.names).toEqual({ [camp!.id]: "Autumn news" });
    expect(entries.find((e) => e.action === "website.folder_created")!.names).toEqual({ [folder!.id]: "Accounts" });
  });
});


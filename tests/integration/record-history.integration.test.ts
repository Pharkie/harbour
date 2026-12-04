import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * ONE PERSON'S RECORD CHANGES, AND A MEMBER'S OWN EDITS IN THEM.
 *
 * A member's own save (`updateOwnProfile`) writes the audit row a staff edit
 * writes: which fields changed, never their values, and only the fields whose
 * stored value moved (every form save posts every field back).
 * `recordChangeHistory` reads those rows for one person: when, which fields,
 * and whether the person, staff or a key made the change.
 */
describe.skipIf(!(await testDbAvailable()))("record change history (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let account: typeof import("../../src/services/account.js");
  let members: typeof import("../../src/services/members.js");
  let history: typeof import("../../src/services/record-history.js");
  let eq: typeof import("drizzle-orm").eq;
  const admin = { id: "00000000-0000-0000-0000-00000000c0a1", role: "superadmin" as const };
  let memberId = "";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    account = await import("../../src/services/account.js");
    members = await import("../../src/services/members.js");
    history = await import("../../src/services/record-history.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "office-history@example.org", firstName: "Ada", lastName: "Office", fullName: "Ada Office" });
    const [m] = await db
      .insert(schema.members)
      .values({ email: "ben-history@example.org", firstName: "Ben", lastName: "Member", fullName: "Ben Member", address: "1 Old Street", phone: "0100" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  const auditRows = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));

  it("audits a member's own edit by field name, without the values, and only what changed", async () => {
    const self = { id: memberId, role: "member" as const };
    // The form posts everything back: only the address moved.
    expect(await account.updateOwnProfile(self, { name: "Ben Member", phone: "0100", address: "2 New Road" })).toEqual({ ok: true });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "member.profile_updated", actorId: memberId, detail: { fields: ["address"] } });
    // The log is no store of addresses, old or new.
    expect(JSON.stringify(rows[0])).not.toMatch(/Old Street|New Road/);

    // The same values again write nothing.
    await account.updateOwnProfile(self, { name: "Ben Member", phone: "0100", address: "2 New Road" });
    expect(await auditRows()).toHaveLength(1);
  });

  it("lists one person's changes, newest first, with who made each, and since a date", async () => {
    await account.updateOwnProfile({ id: memberId, role: "member" }, { address: "2 New Road" });
    // The member's edit, a year ago.
    await db.update(schema.auditLog).set({ createdAt: new Date(Date.now() - 365 * 86_400_000) }).where(eq(schema.auditLog.subjectId, memberId));
    await members.updateMember(admin, memberId, { phone: "0200" });

    const all = await history.recordChangeHistory(admin, memberId);
    expect(all.map((c) => [c.action, c.fields, c.by, c.byLabel])).toEqual([
      ["member.profile_updated", ["phone"], "staff", "Ada Office"],
      ["member.profile_updated", ["address"], "self", "Ben Member"],
    ]);
    expect(all[0]!.what).toBe("Profile edited");

    const recent = await history.recordChangeHistory(admin, memberId, { since: new Date(Date.now() - 180 * 86_400_000) });
    expect(recent.map((c) => c.fields)).toEqual([["phone"]]);
  });

  it("is refused to anyone whose role does not read the record's changes", async () => {
    await expect(history.recordChangeHistory({ id: memberId, role: "member" }, memberId)).rejects.toMatchObject({ code: "forbidden" });
  });
});

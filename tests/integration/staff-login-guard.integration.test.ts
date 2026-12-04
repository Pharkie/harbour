import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: the erase below reaches it.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-staff-guard-"));

const hasDb = await testDbAvailable();

// A record that holds a staff role is a way into Harbour, so what could take
// it over or take it away is superadmin-only (services/staff-logins.ts;
// docs/roles.md, "Privilege-escalation guards"). People-write alone must
// not let the Membership secretary change a superadmin's email and ask for a
// reset, or archive, erase or merge them away, the last superadmin
// included.

describe.skipIf(!hasDb)("staff logins: superadmin-only changes (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let membersSvc: typeof import("../../src/services/members.js");
  let archiveSvc: typeof import("../../src/services/member-archive.js");
  let eraseSvc: typeof import("../../src/services/member-erase.js");
  let mergeSvc: typeof import("../../src/services/member-merge.js");
  let erasureSvc: typeof import("../../src/services/erasure-requests.js");

  type Role = "member" | "superadmin" | "registration_admin" | "registration_officer" | "events_admin";
  let secretary: { id: string; role: "registration_admin" };
  let superadmin: { id: string; role: "superadmin" };
  let targetId: string; // a second superadmin, the one under attack

  const mk = async (email: string, role: Role, extra: Record<string, unknown> = {}) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "Sam", lastName: email.split("@")[0]!, ...extra })
      .returning({ id: schema.members.id });
    await grantRoles(m!.id, [role]);
    return m!.id;
  };
  const row = async (id: string) =>
    (await db.select({ email: schema.members.email, filingState: schema.members.filingState, deletedAt: schema.members.deletedAt }).from(schema.members).where(eq(schema.members.id, id)))[0];

  const rolesOf = async (id: string) => (await db.select({ role: schema.memberRoles.role }).from(schema.memberRoles).where(eq(schema.memberRoles.memberId, id))).map((r) => r.role);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
    membersSvc = await import("../../src/services/members.js");
    archiveSvc = await import("../../src/services/member-archive.js");
    eraseSvc = await import("../../src/services/member-erase.js");
    mergeSvc = await import("../../src/services/member-merge.js");
    erasureSvc = await import("../../src/services/erasure-requests.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    secretary = { id: await mk("secretary@example.org", "registration_admin"), role: "registration_admin" };
    superadmin = { id: await mk("super@example.org", "superadmin"), role: "superadmin" };
    targetId = await mk("target@example.org", "superadmin");
  });

  describe("the sign-in email", () => {
    it("the Membership secretary can't change a superadmin's, or any staff record's", async () => {
      await expect(membersSvc.updateMember(secretary, targetId, { email: "mine+x@example.org" })).rejects.toThrow(/Only a superadmin/);
      expect((await row(targetId))!.email).toBe("target@example.org");

      const eventsId = await mk("events@example.org", "events_admin");
      await expect(membersSvc.updateMember(secretary, eventsId, { email: "mine+y@example.org" })).rejects.toThrow(/Only a superadmin/);
    });

    it("still edits the rest of a staff record, and an unchanged email rides along", async () => {
      await membersSvc.updateMember(secretary, targetId, { phone: "01632 960890" });
      await membersSvc.updateMember(secretary, targetId, { email: "TARGET@example.org" });
      expect((await row(targetId))!.email).toBe("target@example.org");
    });

    it("still changes an ordinary member's", async () => {
      const memberId = await mk("m@example.org", "member");
      await membersSvc.updateMember(secretary, memberId, { email: "m2@example.org" });
      expect((await row(memberId))!.email).toBe("m2@example.org");
    });

    it("a superadmin changes a superadmin's", async () => {
      await membersSvc.updateMember(superadmin, targetId, { email: "target2@example.org" });
      expect((await row(targetId))!.email).toBe("target2@example.org");
    });
  });

  describe("archive", () => {
    it("the Membership secretary can't archive a superadmin; a superadmin can", async () => {
      await expect(archiveSvc.archiveMember(secretary, targetId)).rejects.toThrow(/Only a superadmin/);
      expect((await row(targetId))!.filingState).not.toBe("archived");

      expect(await archiveSvc.archiveMember(superadmin, targetId)).toEqual({ ok: true });
      expect((await row(targetId))!.filingState).toBe("archived");
    });

    it("the Membership secretary still archives an ordinary member", async () => {
      const memberId = await mk("m@example.org", "member");
      expect(await archiveSvc.archiveMember(secretary, memberId)).toEqual({ ok: true });
    });

    it("logging an erasure request archives, so it is refused the same way, before anything is logged", async () => {
      const input = { receivedAt: new Date("2026-09-27T09:00:00Z"), arrivedVia: "email" };
      await expect(erasureSvc.logErasureRequest(secretary, targetId, input)).rejects.toThrow(/Only a superadmin/);
      expect(await db.select().from(schema.erasureRequests)).toHaveLength(0);
    });
  });

  describe("erase", () => {
    it("the Membership secretary can't erase a superadmin; a superadmin can", async () => {
      await expect(eraseSvc.eraseMember(secretary, targetId, "Sam target")).rejects.toThrow(/Only a superadmin/);
      expect(await row(targetId)).toBeDefined();

      expect(await eraseSvc.eraseMember(superadmin, targetId, "Sam target")).toEqual({ ok: true });
      expect(await row(targetId)).toBeUndefined();
      // Their staff roles go with the row.
      expect(await rolesOf(targetId)).toEqual([]);
    });
  });

  describe("merge", () => {
    it("the Membership secretary can't merge a superadmin away, or into another record", async () => {
      const dupId = await mk("dup@example.org", "member");
      await expect(mergeSvc.mergeMembers(secretary, dupId, targetId)).rejects.toThrow(/Only a superadmin/);
      await expect(mergeSvc.mergeMembers(secretary, targetId, dupId)).rejects.toThrow(/Only a superadmin/);
      expect((await row(targetId))!.deletedAt).toBeNull();
      expect((await row(dupId))!.deletedAt).toBeNull();
    });

    it("a superadmin can, and the merged record's staff roles go with it, not to the survivor", async () => {
      const dupId = await mk("dup@example.org", "member");
      await mergeSvc.mergeMembers(superadmin, dupId, targetId);
      expect((await row(targetId))!.deletedAt).not.toBeNull();
      expect(await rolesOf(targetId)).toEqual([]);
      expect(await rolesOf(dupId)).toEqual([]);
    });
  });

  describe("the last superadmin", () => {
    beforeEach(async () => {
      // Leave `superadmin` as the only one who can sign in.
      await db.delete(schema.members).where(eq(schema.members.id, targetId));
    });

    it("can't be archived, erased or merged away, even by themselves", async () => {
      await expect(archiveSvc.archiveMember(superadmin, superadmin.id)).rejects.toThrow(/last superadmin/);
      await expect(eraseSvc.eraseMember(superadmin, superadmin.id, "Sam super")).rejects.toThrow(/last superadmin/);
      const dupId = await mk("dup@example.org", "member");
      await expect(mergeSvc.mergeMembers(superadmin, dupId, superadmin.id)).rejects.toThrow(/last superadmin/);
      expect(await row(superadmin.id)).toMatchObject({ filingState: "member", deletedAt: null });
    });

    it("an archived superadmin can't sign in, so doesn't count as another", async () => {
      await mk("archived-super@example.org", "superadmin", { filingState: "archived" });
      await expect(archiveSvc.archiveMember(superadmin, superadmin.id)).rejects.toThrow(/last superadmin/);
      await expect(membersSvc.setMemberRole(superadmin, superadmin.id, "member")).rejects.toThrow(/last superadmin/);
    });
  });

  // The Registration officer sets "UKCP registered" and nothing else, and its
  // screen can't see that a record is archived (that is `person.records`).
  describe("an archived record", () => {
    it("refuses the Registration officer's one field", async () => {
      const officer = { id: await mk("officer@example.org", "registration_officer"), role: "registration_officer" as const };
      const archivedId = await mk("gone@example.org", "member", { filingState: "archived" });
      await expect(membersSvc.updateMember(officer, archivedId, { ukcpRegistered: true })).rejects.toThrow(/archived/);

      const liveId = await mk("live@example.org", "member");
      await membersSvc.updateMember(officer, liveId, { ukcpRegistered: true });
      const [live] = await db.select({ ukcp: schema.members.ukcpRegistered }).from(schema.members).where(eq(schema.members.id, liveId));
      expect(live!.ukcp).toBe(true);
    });
  });
});

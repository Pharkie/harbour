import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// setMemberRole: superadmin-only, and the last superadmin can't be demoted (so
// the system is never locked out of full access). Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("setMemberRole (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let setMemberRole: typeof import("../../src/services/members.js")["setMemberRole"];
  let setMemberRoles: typeof import("../../src/services/members.js")["setMemberRoles"];
  let actorById: typeof import("../../src/services/staff-roles.js")["actorById"];
  let staffHolders: typeof import("../../src/services/staff-roles.js")["staffHolders"];
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    ({ setMemberRole, setMemberRoles } = await import("../../src/services/members.js"));
    ({ actorById, staffHolders } = await import("../../src/services/staff-roles.js"));
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());

  const mk = async (email: string, role: "member" | "superadmin" | "events_admin") => {
    const [m] = await db.insert(schema.members).values({ firstName: "T", lastName: email, email }).returning({ id: schema.members.id });
    await grantRoles(m!.id, [role]);
    return m!.id;
  };

  beforeEach(async () => resetDb());

  it("a superadmin can promote a member and demote them again", async () => {
    const superId = await mk("a@example.org", "superadmin");
    const otherSuperId = await mk("a2@example.org", "superadmin"); // so the last-superadmin guard isn't tripped
    const memberId = await mk("m@example.org", "member");
    const actor = { id: superId, role: "superadmin" as const };

    const promoted = await setMemberRole(actor, memberId, "registration_admin");
    expect(promoted?.role).toBe("registration_admin");

    const demoted = await setMemberRole(actor, memberId, "member");
    expect(demoted?.role).toBe("member");
    void otherSuperId;
  });

  it("gives several roles, and the person's access is their sum", async () => {
    const superId = await mk("s@example.org", "superadmin");
    const memberId = await mk("both@example.org", "member");
    const actor = { id: superId, role: "superadmin" as const };

    const record = await setMemberRoles(actor, memberId, ["treasurer", "events_admin"]);
    expect(record?.roles).toEqual(["events_admin", "treasurer"]);

    const { can, roleCan } = await import("../../src/lib/capabilities.js");
    const them = await actorById(memberId);
    expect(roleCan(them, "events", "write")).toBe(true);
    expect(can(them, "person.payments", "read")).toBe(true);

    expect((await setMemberRoles(actor, memberId, []))?.roles).toEqual([]);
    expect((await actorById(memberId))?.roles).toEqual([]);
  });

  it("refuses to demote the last superadmin", async () => {
    const superId = await mk("only-super@example.org", "superadmin");
    const actor = { id: superId, role: "superadmin" as const };
    await expect(setMemberRole(actor, superId, "member")).rejects.toThrow(/last superadmin/i);
    expect((await actorById(superId))?.roles).toEqual(["superadmin"]); // unchanged
  });

  it("Staff access lists who can sign in with each role, for a superadmin only", async () => {
    const superId = await mk("super@example.org", "superadmin");
    const actor = { id: superId, role: "superadmin" as const };
    const both = await mk("both-roles@example.org", "member");
    await setMemberRoles(actor, both, ["treasurer", "events_admin"]);
    const archived = await mk("archived@example.org", "events_admin");
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, archived));
    const deleted = await mk("deleted@example.org", "events_admin");
    await db.update(schema.members).set({ deletedAt: new Date() }).where(eq(schema.members.id, deleted));
    await mk("plain@example.org", "member");

    const holders = await staffHolders(actor);
    expect(holders.map((h) => [h.name, h.roles])).toEqual([
      ["T both-roles@example.org", ["events_admin", "treasurer"]],
      ["T super@example.org", ["superadmin"]],
    ]);

    for (const role of ["events_admin", "registration_admin", "treasurer"] as const) {
      await expect(staffHolders({ id: both, role })).rejects.toThrow(/superadmin/i);
    }
    await expect(staffHolders({ id: both, role: "treasurer", roles: ["events_admin", "treasurer"] })).rejects.toThrow(/superadmin/i);
    await expect(staffHolders(null)).rejects.toThrow(/superadmin/i);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Institutions (managed list) + member affiliations: CRUD, the replace/read of a
// member's trained/current links, id validation, the in-use delete guard, and authz.
describe.skipIf(!hasDb)("affiliations service (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/affiliations.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const noRights = { id: "00000000-0000-0000-0000-0000000000c2", role: "member" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/affiliations.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("creates, lists (active vs all), renames and deactivates", async () => {
    const { id } = await svc.createInstitution(admin, "Regent's University London");
    await svc.createInstitution(admin, "Metanoia Institute");
    expect((await svc.listInstitutions()).map((i) => i.name)).toContain("Regent's University London");

    await svc.updateInstitution(admin, id, { active: false });
    expect((await svc.listInstitutions()).some((i) => i.id === id)).toBe(false); // active-only
    expect((await svc.listInstitutions({ includeInactive: true })).some((i) => i.id === id)).toBe(true);
  });

  it("rejects a duplicate name", async () => {
    await svc.createInstitution(admin, "Metanoia Institute");
    await expect(svc.createInstitution(admin, "Metanoia Institute")).rejects.toThrow();
  });

  it("replaces + reads a member's trained/current links, validating ids and de-duping", async () => {
    const [m] = await db.insert(schema.members).values({ email: "a@example.com", firstName: "A", lastName: "B" }).returning();
    const regents = await svc.createInstitution(admin, "Regent's University London");
    const metanoia = await svc.createInstitution(admin, "Metanoia Institute");

    await svc.replaceMemberAffiliations(m!.id, [regents.id, regents.id, "00000000-0000-0000-0000-0000000000ff"], [metanoia.id]);
    const aff = await svc.getMemberAffiliations(m!.id);
    expect(aff.trained.map((i) => i.name)).toEqual(["Regent's University London"]); // deduped, bogus id dropped
    expect(aff.current.map((i) => i.name)).toEqual(["Metanoia Institute"]);

    // Replacing again fully overwrites.
    await svc.replaceMemberAffiliations(m!.id, [], [regents.id]);
    const aff2 = await svc.getMemberAffiliations(m!.id);
    expect(aff2.trained).toHaveLength(0);
    expect(aff2.current.map((i) => i.name)).toEqual(["Regent's University London"]);
  });

  it("reports a distinct-member inUse count and refuses to delete an in-use institution", async () => {
    const [m] = await db.insert(schema.members).values({ email: "c@example.com", firstName: "C", lastName: "D" }).returning();
    const inst = await svc.createInstitution(admin, "Existential Academy");
    const spare = await svc.createInstitution(admin, "Spare Institute");
    // Same member linked as BOTH trained + current — still one distinct member.
    await svc.replaceMemberAffiliations(m!.id, [inst.id], [inst.id]);

    const listed = await svc.listInstitutions({ includeInactive: true });
    expect(listed.find((i) => i.id === inst.id)!.inUse).toBe(1);
    expect(listed.find((i) => i.id === spare.id)!.inUse).toBe(0);

    await expect(svc.deleteInstitution(admin, inst.id)).rejects.toThrow();
    expect(await svc.deleteInstitution(admin, spare.id)).toBe(true); // unused → deletes
  });

  it("gates management on People at Edit, not Settings", async () => {
    await expect(svc.createInstitution(noRights, "Nope")).rejects.toThrow();
    const sec = { id: "00000000-0000-0000-0000-0000000000c3", role: "registration_admin" as const, roles: ["registration_admin"] as const };
    const journal = { id: "00000000-0000-0000-0000-0000000000c4", role: "journal_admin" as const, roles: ["journal_admin"] as const };
    const inst = await svc.createInstitution(sec, "Regent's University");
    expect(await svc.updateInstitution(sec, inst.id, { name: "Regent's University London", approved: true })).toBe(true);
    await expect(svc.createInstitution(journal, "Nope")).rejects.toThrow();
    await expect(svc.updateInstitution(journal, inst.id, { active: false })).rejects.toThrow();
    // A key with People at Edit renames one; one without it is refused.
    const { SECTION_COVERS } = await import("../../src/lib/capabilities.js");
    const viaKey = (grants: Record<string, string>) => ({ ...sec, viaKey: { id: "k", name: "Claude", grants: grants as never } });
    expect(await svc.updateInstitution(viaKey({ ...SECTION_COVERS.people.write }), inst.id, { name: "Regent's" })).toBe(true);
    await expect(svc.updateInstitution(viaKey({ "person.basic": "edit" }), inst.id, { name: "Nope" })).rejects.toThrow();
  });
});

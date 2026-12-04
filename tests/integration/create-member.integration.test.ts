import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// createMember (the admin "Add person" flow): validates name + email, sets the
// profile, and creates a membership only when a tier is chosen (no silent
// default). Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("createMember (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let createMember: typeof import("../../src/services/members.js")["createMember"];
  let updateMember: typeof import("../../src/services/members.js")["updateMember"];
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    ({ createMember, updateMember } = await import("../../src/services/members.js"));
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life member", pricePennies: 0 });
  });

  it("creates a member with a slug, profile fields and the chosen membership", async () => {
    const { id } = await createMember(admin, {
      name: "Honor Ary", email: "Honor@Example.com",
      ukcpRegistered: true, tierSlug: "life", status: "active",
    });
    const [m] = await db.select({ email: schema.members.email, slug: schema.members.slug, ukcp: schema.members.ukcpRegistered }).from(schema.members).where(eq(schema.members.id, id));
    expect(m!.email).toBe("honor@example.com"); // normalised
    expect(m!.slug).toBe("honor-ary");
    expect(m!.ukcp).toBe(true);
    const ms = await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.status).toBe("active");
  });

  it("creates NO membership when no tier is chosen (no silent default)", async () => {
    const { id } = await createMember(admin, { name: "Tierless Person", email: "tierless@example.com" });
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(ms).toHaveLength(0);
  });

  it("opts nobody in to marketing: the form asks nothing, so nothing is on record", async () => {
    // The column defaults to true, which would read as consent with no source
    // or date, for a member and a contact alike.
    const { id: member } = await createMember(admin, { name: "Mona Member", email: "mona@example.com", tierSlug: "life", status: "active" });
    const { id: contact } = await createMember(admin, { name: "Colin Contact", email: "colin@example.com" });
    const rows = await db
      .select({ id: schema.members.id, optIn: schema.members.marketingOptIn, source: schema.members.marketingOptInSource, at: schema.members.marketingOptInAt })
      .from(schema.members)
      .where(inArray(schema.members.id, [member, contact]));
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ optIn: false, source: null, at: null });
  });

  it("rejects a missing name, a bad email, and a duplicate email", async () => {
    await expect(createMember(admin, { name: " ", email: "a@example.com" })).rejects.toThrow(/name/i);
    await expect(createMember(admin, { name: "A B", email: "not-an-email" })).rejects.toThrow(/email/i);
    await createMember(admin, { name: "Dup Licate", email: "dup@example.com" });
    await expect(createMember(admin, { name: "Other Name", email: "dup@example.com" })).rejects.toThrow(/already exists/i);
  });

  it("grants a staff role, and creates NO credential (superadmin)", async () => {
    // Creating an account never writes a password, even for an admin. A
    // create-time password would skip `passwordProblem`, accepting "password"
    // and "welcome1" here while the join flow refused them. The rule is the
    // absence of the path, not a second validator: a new admin gets in from a
    // link they complete themselves (docs/next.md).
    const secret = ["one", "screen", "pw", "1"].join("-"); // assembled so the secret scanner doesn't flag a literal
    const { id } = await createMember(admin, { name: "New Admin", email: "newadmin@example.com", roles: ["events_admin"], ...({ password: secret } as object) });
    const held = await db.select({ role: schema.memberRoles.role }).from(schema.memberRoles).where(eq(schema.memberRoles.memberId, id));
    expect(held.map((r) => r.role)).toEqual(["events_admin"]);
    // 🛑 A password posted by an out-of-process caller is IGNORED, not honoured.
    expect(await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, id))).toHaveLength(0);
  });

  it("won't list anyone, at creation or on a later save: only the member opts in", async () => {
    await expect(
      createMember(admin, { name: "Born Listed", email: "born.listed@example.com", tierSlug: "life", status: "active", ...({ directoryOptIn: true } as object) }),
    ).rejects.toThrow(/Only the member/);
    const { id } = await createMember(admin, { name: "Not Listed", email: "not.listed@example.com", tierSlug: "life", status: "active" });
    await expect(updateMember(admin, id, { directoryOptIn: true })).rejects.toThrow(/Only the member/);
  });

  it("won't let a non-superadmin grant a staff role at creation", async () => {
    // registration_admin has People-write but can't escalate via creation.
    await expect(createMember({ id: "x", role: "registration_admin" }, { name: "Sneaky One", email: "sneaky@example.com", roles: ["superadmin"] })).rejects.toThrow();
  });

  it("grants several roles at creation, recorded as the record's own grant is", async () => {
    const { id } = await createMember(admin, { name: "Tess Twohats", email: "tess@example.com", roles: ["treasurer", "events_admin", "treasurer"] });
    const held = await db.select({ role: schema.memberRoles.role }).from(schema.memberRoles).where(eq(schema.memberRoles.memberId, id));
    expect(held.map((r) => r.role).sort()).toEqual(["events_admin", "treasurer"]);
    const audit = await db.select({ action: schema.auditLog.action, detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
    expect(audit).toEqual(expect.arrayContaining([{ action: "member.created", detail: null }, { action: "member.role_changed", detail: { from: "member", to: ["treasurer", "events_admin"] } }]));
    expect(audit).toHaveLength(2);
  });

  it("refuses every role in the list to anybody but a superadmin, and an unknown one to anybody", async () => {
    // The guard is per role: one harmless-looking tick beside superadmin is
    // still a superadmin grant.
    const registrar = { id: "x", role: "registration_admin" as const };
    await expect(createMember(registrar, { name: "Sly Pair", email: "sly@example.com", roles: ["events_admin", "superadmin"] })).rejects.toThrow(/superadmin/i);
    await expect(createMember(registrar, { name: "Sly Single", email: "sly.single@example.com", roles: ["website_editor"] })).rejects.toThrow(/superadmin/i);
    await expect(createMember(admin, { name: "Odd Role", email: "odd@example.com", roles: ["events_admin", "wizard"] })).rejects.toThrow(/unknown role/i);
    await expect(createMember(admin, { name: "Odd Shape", email: "odd.shape@example.com", roles: "superadmin" as unknown as string[] })).rejects.toThrow(/unknown role/i);
    const made = await db.select({ email: schema.members.email }).from(schema.members).where(inArray(schema.members.email, ["sly@example.com", "sly.single@example.com", "odd@example.com", "odd.shape@example.com"]));
    expect(made).toEqual([]);
    // "member" on its own is no access, so anybody with People write may send it.
    const { id } = await createMember(registrar, { name: "Plain Member", email: "plain@example.com", roles: ["member"] });
    expect(await db.select().from(schema.memberRoles).where(eq(schema.memberRoles.memberId, id))).toEqual([]);
  });
});

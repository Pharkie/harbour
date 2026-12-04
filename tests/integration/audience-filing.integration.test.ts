import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Email audiences and the filing axis.
//
// What this pins: the system saved views carry a `filing` filter, and
// viewAudienceWhere must honour it. A dropped key resolves the "Lapsed" and
// "Archived" audiences to every member, and a menu item labelled "Archived"
// that would mail a thousand ordinary members is the dangerous half, even with
// consent stopping an actual send.

describe.skipIf(!hasDb)("email audiences honour the filing axis (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let actor: { id: string; role: "superadmin" };

  const person = async (email: string, opts: { status: "active" | "lapsed"; archived?: boolean }) => {
    const [tier] = await db.select({ id: schema.membershipTiers.id }).from(schema.membershipTiers).limit(1);
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "A", lastName: email.split("@")[0]!, marketingOptIn: true, filingState: opts.archived ? "archived" : "member" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: opts.status });
    return m!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" });

    await person("a1@example.org", { status: "active" });
    await person("a2@example.org", { status: "active" });
    await person("l1@example.org", { status: "lapsed" });
    // Archived people keep marketingOptIn true here ON PURPOSE, so the test
    // proves the FILING filter does the work rather than consent masking it.
    await person("x1@example.org", { status: "lapsed", archived: true });
  });

  const countOf = (name: string) => async () => {
    const auds = await svc.listAudiences(actor, "newsletter");
    return auds.find((a) => a.name === name)?.count ?? null;
  };

  it("Former members and Archived are DIFFERENT populations, not the same number", async () => {
    // The exact symptom: both showed the same count because the key was ignored.
    const [lapsed] = await db.insert(schema.savedViews).values({ name: "Former members", scope: "system", filter: { categories: ["member"], filing: ["Lapsed"] }, position: 3 }).returning({ id: schema.savedViews.id });
    expect(lapsed).toBeTruthy();
    await db.insert(schema.savedViews).values({ name: "Lapsed audience", scope: "shared", filter: { categories: ["member"], filing: ["Lapsed"] }, position: 9 });
    await db.insert(schema.savedViews).values({ name: "Archived audience", scope: "shared", filter: { categories: ["member"], filing: ["Archived"] }, position: 10 });
    await db.insert(schema.savedViews).values({ name: "Current audience", scope: "shared", filter: { categories: ["member"], filing: ["Current"] }, position: 11 });

    expect(await countOf("Lapsed audience")()).toBe(1);
    expect(await countOf("Archived audience")()).toBe(1);
    expect(await countOf("Current audience")()).toBe(2);
  });

  it("an unrecognised filing value reaches NOBODY, rather than everybody", async () => {
    // A mailing list is the wrong place to fail open: a typo in a filter must
    // not quietly widen the audience to the whole register.
    await db.insert(schema.savedViews).values({ name: "Nonsense", scope: "shared", filter: { categories: ["member"], filing: ["Wibble"] }, position: 12 });
    expect(await countOf("Nonsense")()).toBe(0);
  });

  it("NEVER offers Archived or Everyone as an email audience", async () => {
    // §29: archiving takes somebody out of every mailing, so offering it is
    // offering the one thing the filing state exists to prevent. Everyone sweeps
    // in lapsed members and non-member contacts.
    await db.insert(schema.savedViews).values([
      { name: "Everyone", scope: "system", filter: {}, position: 0 },
      { name: "Archived", scope: "system", filter: { categories: ["member"], filing: ["Archived"] }, position: 4 },
      { name: "Former members", scope: "system", filter: { categories: ["member"], filing: ["Lapsed"] }, position: 3 },
    ]);
    const names = (await svc.listAudiences(actor, "newsletter")).map((a) => a.name);
    expect(names).not.toContain("Everyone");
    expect(names).not.toContain("Archived");
    // Former members stays — chasing renewals is what that cohort is for.
    expect(names).toContain("Former members");
  });

  it("the event-reminder picker refuses them too", async () => {
    await db.insert(schema.savedViews).values([
      { name: "Everyone", scope: "system", filter: {}, position: 0 },
      { name: "Archived", scope: "system", filter: { categories: ["member"], filing: ["Archived"] }, position: 4 },
    ]);
    const names = (await svc.listReminderAudiences(actor)).map((a) => a.name);
    expect(names).not.toContain("Everyone");
    expect(names).not.toContain("Archived");
  });
});

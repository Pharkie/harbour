import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Saved-view audiences run THE SAME predicate as the People list.
//
// What this pins: the audience builder shares lib/people-filter.ts with the
// People list. A parallel SQL implementation drops every key it doesn't know, so
// a view saved as "Active members" (statuses: ["Active"]) would mail lapsed and
// cancelled members too while the picker showed a confidently wrong count; the
// same goes for q, renewal, directory and countries. These tests pin each axis
// with a population where dropping it changes the answer, plus the two
// fail-closed rules (unknown key → unofferable and unresolvable; NOT_EMAILABLE
// views refuse at resolve time, not just in the picker — a saved draft can
// still point there).

describe.skipIf(!hasDb)("saved-view audiences match the People list (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let actor: { id: string; role: "superadmin" };

  const person = async (email: string, opts: { status?: "active" | "lapsed"; renewalType?: "auto" | "manual"; directoryOptIn?: boolean; country?: string; first?: string } = {}) => {
    const [tier] = await db.select({ id: schema.membershipTiers.id }).from(schema.membershipTiers).limit(1);
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: opts.first ?? "A", lastName: email.split("@")[0]!, marketingOptIn: true, directoryOptIn: opts.directoryOptIn ?? false, country: opts.country })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: opts.status ?? "active", renewalType: opts.renewalType ?? "auto" });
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

    // Everyone consents, so any wrong count below is the FILTER failing, never
    // consent masking it. Two active, one lapsed — the C1 populations.
    await person("active1@example.org", { status: "active", renewalType: "auto", country: "United Kingdom" });
    await person("active2@example.org", { status: "active", renewalType: "manual", directoryOptIn: true, first: "Needle" });
    await person("lapsed1@example.org", { status: "lapsed", renewalType: "manual" });
  });

  const countOf = async (name: string) => {
    const auds = await svc.listAudiences(actor, "newsletter");
    return auds.find((a) => a.name === name)?.count ?? null;
  };

  it("a statuses view EXCLUDES lapsed members", async () => {
    await db.insert(schema.savedViews).values({ name: "Active only", scope: "shared", filter: { categories: ["member"], statuses: ["Active"] }, position: 20 });
    expect(await countOf("Active only")).toBe(2); // NOT 3 — the lapsed member is out
  });

  it("the legacy singular status shape is honoured identically", async () => {
    // System views seeded by an early migration carry {"status": "Active"}; the
    // server must normalise exactly as the People island does.
    await db.insert(schema.savedViews).values({ name: "Active legacy", scope: "shared", filter: { status: "Active", categories: ["member"] }, position: 21 });
    expect(await countOf("Active legacy")).toBe(2);
  });

  it("a q (search) view reaches only the matching people", async () => {
    await db.insert(schema.savedViews).values({ name: "Needle search", scope: "shared", filter: { q: "needle" }, position: 22 });
    expect(await countOf("Needle search")).toBe(1);
  });

  it("renewal, directory and country views each select their own people", async () => {
    await db.insert(schema.savedViews).values({ name: "Manual renewers", scope: "shared", filter: { categories: ["member"], renewal: ["Manual"] }, position: 23 });
    await db.insert(schema.savedViews).values({ name: "Listed", scope: "shared", filter: { directory: ["Opted in"] }, position: 24 });
    await db.insert(schema.savedViews).values({ name: "UK addresses", scope: "shared", filter: { countries: ["United Kingdom"] }, position: 25 });
    expect(await countOf("Manual renewers")).toBe(2); // active2 + lapsed1
    expect(await countOf("Listed")).toBe(1);
    expect(await countOf("UK addresses")).toBe(1);
  });

  it("a view with a key the predicate doesn't know is unofferable AND unresolvable", async () => {
    // Fail closed on the DIMENSION, not just the value: a future client facet
    // stored before the matcher learns it must never widen an audience.
    const [v] = await db
      .insert(schema.savedViews)
      .values({ name: "From the future", scope: "shared", filter: { categories: ["member"], futureAxis: ["x"] } as never, position: 26 })
      .returning({ id: schema.savedViews.id });
    expect((await svc.listAudiences(actor, "newsletter")).find((a) => a.name === "From the future")).toBeUndefined();
    await expect(svc.audienceRecipientsFor({ viewId: v!.id }, "newsletter")).rejects.toThrow(/doesn't know/);
  });

  it("renaming a system view does not make it mailable — the rule reads the filter", async () => {
    // System views have no stable id or slug (even the migrations match on name),
    // so a test that keys on the name alone would let a renamed Archived row turn
    // back into a mailing audience.
    const [renamedArchived] = await db
      .insert(schema.savedViews)
      .values({ name: "Filed away", scope: "system", filter: { categories: ["member"], filing: ["Archived"] }, position: 30 })
      .returning({ id: schema.savedViews.id });
    const [renamedEveryone] = await db.insert(schema.savedViews).values({ name: "All contacts", scope: "system", filter: {}, position: 31 }).returning({ id: schema.savedViews.id });

    const offered = (await svc.listAudiences(actor, "newsletter")).map((a) => a.name);
    expect(offered, "an archived audience under any name").not.toContain("Filed away");
    expect(offered, "a system view that narrows nothing is Everyone").not.toContain("All contacts");

    await expect(svc.audienceRecipientsFor({ viewId: renamedArchived!.id }, "newsletter")).rejects.toThrow(/not a mailable audience/);
    await expect(svc.audienceRecipientsFor({ viewId: renamedEveryone!.id }, "newsletter")).rejects.toThrow(/not a mailable audience/);

    // A view staff created themselves is still their own business.
    const [ownView] = await db.insert(schema.savedViews).values({ name: "My people", scope: "shared", filter: {}, position: 32 }).returning({ id: schema.savedViews.id });
    expect((await svc.listAudiences(actor, "newsletter")).map((a) => a.name)).toContain("My people");
    await expect(svc.audienceRecipientsFor({ viewId: ownView!.id }, "newsletter")).resolves.toBeInstanceOf(Array);
  });

  it("the offered count is the count that will SEND — per category, not category-blind", async () => {
    // The composer's "Send live email to N people" button reads `listAudiences`,
    // which must pass the category as saveDraft and sendCampaign do. Without it
    // the headline number ignores the per-category unsubscribe, the single
    // population it exists to respect, and reads high by exactly those people.
    const [view] = await db
      .insert(schema.savedViews)
      .values({ name: "Actives", scope: "shared", filter: { categories: ["member"], statuses: ["Active"] }, position: 40 })
      .returning({ id: schema.savedViews.id });

    // Two active, consenting members; ONE of them has opted out of newsletter
    // only. Opt-out is stored as the PRESENCE of a member_email_prefs row
    // (lib/email-prefs.ts: subscribed unless a row says otherwise).
    const optedOut = await person("optout@example.org", { status: "active" });
    await person("subscribed@example.org", { status: "active" });
    await db.insert(schema.memberEmailPrefs).values({ memberId: optedOut, category: "newsletter" });

    const countFor = async (category: "newsletter" | "announcements") =>
      (await svc.listAudiences(actor, category)).find((a) => a.name === "Actives")?.count ?? null;

    // The two categories must give DIFFERENT answers on this population, or the
    // test would pass against the category-blind version too. Stated as the
    // relationship rather than two absolutes, so the shared beforeEach fixture
    // can grow without this becoming a fixture-size assertion.
    const announcements = await countFor("announcements");
    expect(announcements, "the view selects the active members").toBeGreaterThan(0);
    expect(await countFor("newsletter"), "exactly the newsletter opt-out is missing").toBe(announcements! - 1);

    // And the offered count must equal what the send actually reaches — the two
    // figures that disagreed on screen.
    for (const category of ["newsletter", "announcements"] as const) {
      const [draft] = await db
        .insert(schema.emailCampaigns)
        .values({ subject: `Hi ${category}`, blocks: [{ type: "text", text: "Body" }], audienceViewId: view!.id, category, status: "draft" })
        .returning({ id: schema.emailCampaigns.id });
      const sent = await svc.sendCampaign(actor, draft!.id);
      expect(sent.recipientCount, `${category}: offered must equal sent`).toBe(await countFor(category));
    }
  });

  it("a stored audience pointing at system Everyone refuses to RESOLVE, not just to be offered", async () => {
    // The picker does not offer Everyone, but a saved draft or reminder can still
    // carry its id. Resolution is the last gate.
    const [everyone] = await db.insert(schema.savedViews).values({ name: "Everyone", scope: "system", filter: {}, position: 0 }).returning({ id: schema.savedViews.id });
    await expect(svc.audienceRecipientsFor({ viewId: everyone!.id }, "newsletter")).rejects.toThrow(/not a mailable audience/);

    const [draft] = await db
      .insert(schema.emailCampaigns)
      .values({ subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceViewId: everyone!.id, status: "draft" })
      .returning({ id: schema.emailCampaigns.id });
    await expect(svc.sendCampaign(actor, draft!.id)).rejects.toThrow(/not a mailable audience/);
  });
});

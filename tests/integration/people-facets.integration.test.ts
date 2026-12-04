import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EMPTY_PEOPLE_FILTERS, matchesPeopleFilter, type PeopleFilters } from "../../src/lib/people-filter.js";
import { submittableRegistrationYear } from "../../src/lib/registration-cycle.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// People records people, of all different kinds. Two rules are held here,
// both against the real People payload (`queryPeople`) rather than a
// restatement of it:
//
//  · EVERY non-deleted person is listed, so nothing hand-set decides who
//    exists.
//  · What kind of person somebody is comes from their real records: Spoke at
//    (speaker links + accepted proposals), Donated (settled donations, by
//    calendar year), On the committee (an active post) and Newsletter
//    subscriber (the consent record).
describe.skipIf(!hasDb)("People facets and visibility (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let facets: typeof import("../../src/services/people-facets.js");
  let schema: typeof import("../../src/db/schema/index.js");

  let savedViews: typeof import("../../src/services/saved-views.js");

  beforeAll(async () => {
    db = await getTestDb();
    savedViews = await import("../../src/services/saved-views.js");
    members = await import("../../src/services/members.js");
    facets = await import("../../src/services/people-facets.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  let n = 0;
  const person = async (email: string, extra: Partial<typeof schema.members.$inferInsert> = {}) =>
    (await db.insert(schema.members).values({ email, firstName: "P", lastName: `${n++}`, ...extra }).returning({ id: schema.members.id }))[0]!.id;
  const event = async (title: string, startsAt: string, category: string | null = null) =>
    (await db.insert(schema.events).values({ title, slug: `ev-${n++}`, startsAt: new Date(startsAt), category, published: true }).returning({ id: schema.events.id }))[0]!.id;
  const row = async (id: string) => (await members.queryPeople()).find((p) => p.id === id);
  const who = async (f: Partial<PeopleFilters>) =>
    (await members.queryPeople())
      .filter((p) => matchesPeopleFilter(p, { ...EMPTY_PEOPLE_FILTERS, ...f }))
      .map((p) => p.id)
      .sort();

  it("lists a person with no membership, no booking and no tag, and never a deleted one", async () => {
    const bare = await person("bare@example.com", { marketingOptIn: false, filingState: "contact" });
    const gone = await person("gone@example.com", { deletedAt: new Date() });

    const listed = await row(bare);
    expect(listed, "a person with nothing but a record is still a person").toBeDefined();
    expect(listed!.status).toBe("Non-member");
    expect(await row(gone)).toBeUndefined();
  });

  it("Spoke at: a linked speaker and an accepted proposal count; a host, a declined proposal and a guest do not", async () => {
    const conf = await event("Annual Conference 2025", "2025-11-15T10:00:00Z");
    const talk = await event("Heidegger in the consulting room", "2026-03-10T18:00:00Z");
    const speaker = await person("speaker@example.com");
    const host = await person("host@example.com");
    const proposer = await person("proposer@example.com");
    const declined = await person("declined@example.com");

    await db.insert(schema.eventPeople).values([
      { eventId: conf, memberId: speaker, role: "speaker" },
      { eventId: talk, memberId: speaker, role: "speaker" },
      { eventId: conf, memberId: host, role: "host" },
    ]);
    const [form] = await db.insert(schema.forms).values({ title: "Proposals", section: "events" }).returning({ id: schema.forms.id });
    const proposal = async (memberId: string | null, decision: "accepted" | "declined") => {
      const [sub] = await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning({ id: schema.formSubmissions.id });
      await db.insert(schema.eventProposals).values({
        eventId: conf,
        submissionId: sub!.id,
        memberId,
        guestName: memberId ? null : "A Guest",
        guestEmail: memberId ? null : "guest@example.com",
        title: "A talk",
        summary: "About being",
        sessionKind: "talk",
        decision,
      });
    };
    await proposal(proposer, "accepted");
    await proposal(declined, "declined");
    await proposal(null, "accepted");

    expect((await row(speaker))!.spokeAt.sort()).toEqual([conf, talk].sort());
    expect((await row(proposer))!.spokeAt).toEqual([conf]);
    expect((await row(host))!.spokeAt).toEqual([]);
    expect((await row(declined))!.spokeAt).toEqual([]);

    // The facet's vocabulary: both events, newest first, for a role whose
    // People list carries the facet. The Emails admin's list is scoped to an
    // audience's parts, which Spoke at is not (staff permissions D1).
    const offered = await facets.listSpokeAtEvents({ role: "registration_admin" });
    expect(offered.map((e) => e.id)).toEqual([talk, conf]);
    await expect(facets.listSpokeAtEvents({ role: "emails_admin" })).rejects.toThrow();
    await expect(facets.listSpokeAtEvents({ role: "member" })).rejects.toThrow();
  });

  it("Donated: settled donations by calendar year, the Gift Aid declaration naming a donor the payment does not", async () => {
    const donor = await person("donor@example.com");
    const refunded = await person("refunded@example.com");
    const buyer = await person("buyer@example.com");
    const declarant = await person("declarant@example.com");
    const give = async (memberId: string | null, at: string, extra: Partial<typeof schema.contributions.$inferInsert> = {}) =>
      (await db.insert(schema.contributions).values({ memberId, type: "donation", amountPennies: 2000, status: "succeeded", source: "manual", createdAt: new Date(at), ...extra }).returning({ id: schema.contributions.id }))[0]!.id;

    await give(donor, "2024-06-01T12:00:00Z");
    await give(donor, "2024-09-01T12:00:00Z");
    await give(donor, "2025-12-31T23:30:00Z");
    await give(refunded, "2025-03-01T12:00:00Z", { status: "refunded" });
    await give(buyer, "2025-03-01T12:00:00Z", { type: "article_purchase" });
    const anonymous = await give(null, "2023-05-05T12:00:00Z");
    await db.insert(schema.giftAidDeclarations).values({ contributionId: anonymous, memberId: declarant, declarantName: "D", declarantAddress: "1 Road" });

    expect((await row(donor))!.donatedYears).toEqual(["2025", "2024"]);
    expect((await row(refunded))!.donatedYears).toEqual([]);
    expect((await row(buyer))!.donatedYears).toEqual([]);
    expect((await row(declarant))!.donatedYears).toEqual(["2023"]);
  });

  it("On the committee: an appointment on an active post, exec or subcommittee; not a retired post", async () => {
    const chair = await person("chair@example.com");
    const journal = await person("journal@example.com");
    const retired = await person("retired@example.com");
    const nobody = await person("nobody@example.com");
    const [exec] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    const [sub] = await db.insert(schema.committeePositions).values({ title: "Journal", grouping: "subcommittee" }).returning({ id: schema.committeePositions.id });
    const [old] = await db.insert(schema.committeePositions).values({ title: "Old post", active: false }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values([
      { positionId: exec!.id, memberId: chair },
      { positionId: sub!.id, memberId: journal },
      { positionId: old!.id, memberId: retired },
    ]);

    expect((await row(chair))!.onCommittee).toBe(true);
    expect((await row(journal))!.onCommittee).toBe(true);
    expect((await row(retired))!.onCommittee).toBe(false);
    expect((await row(nobody))!.onCommittee).toBe(false);
  });

  it("Newsletter subscriber: the consent record now — the switch on and the Newsletter category not refused", async () => {
    const subscribed = await person("sub@example.com", { marketingOptIn: true });
    const switchedOff = await person("off@example.com", { marketingOptIn: false });
    const categoryOff = await person("catoff@example.com", { marketingOptIn: true });
    const otherCategoryOff = await person("other@example.com", { marketingOptIn: true });
    await db.insert(schema.memberEmailPrefs).values([
      { memberId: categoryOff, category: "newsletter" },
      { memberId: otherCategoryOff, category: "journal" },
    ]);

    expect((await row(subscribed))!.newsletter).toBe(true);
    expect((await row(switchedOff))!.newsletter).toBe(false);
    expect((await row(categoryOff))!.newsletter).toBe(false);
    expect((await row(otherCategoryOff))!.newsletter).toBe(true);
  });

  it("Attended: a kind of event within a period, from places attended; a no-show and a cancelled place do not count", async () => {
    const yearsAgo = (y: number) => new Date(Date.now() - y * 365.25 * 86_400_000).toISOString();
    const conf = await event("Annual Conference", yearsAgo(0.5), "conference");
    const workshop = await event("Dasein workshop", yearsAgo(4), "workshop");
    const future = await event("Next conference", yearsAgo(-0.5), "conference");
    const goer = await person("goer@example.com");
    const earlier = await person("earlier@example.com");
    const noShow = await person("noshow@example.com");
    const cancelled = await person("cancelled@example.com");
    const booked = await person("booked@example.com");
    await db.insert(schema.eventTickets).values([
      { eventId: conf, memberId: goer },
      { eventId: workshop, memberId: earlier, attended: true, attendedAt: new Date(yearsAgo(4)) },
      { eventId: conf, memberId: noShow, attended: false, attendedAt: new Date() },
      { eventId: conf, memberId: cancelled, cancelledAt: new Date() },
      { eventId: future, memberId: booked },
    ]);

    expect(await who({ attended: ["conference"], attendedWithin: "1y" })).toEqual([goer]);
    expect(await who({ attended: ["workshop_cpd"], attendedWithin: "5y" })).toEqual([earlier]);
    expect(await who({ attended: ["workshop_cpd"], attendedWithin: "3y" })).toEqual([]);
    expect(await who({ attended: ["any"] })).toEqual([goer, earlier].sort());
  });

  it("UKCP status: Renewal outstanding until the cycle's renewal is in; the Emails admin may ask registered or not, and is refused the rest", async () => {
    const renewed = await person("renewed@example.com", { ukcpRegistered: true });
    const owing = await person("owing@example.com", { ukcpRegistered: true });
    const unregistered = await person("unregistered@example.com");
    await db.insert(schema.accreditationSubmissions).values([
      { memberId: renewed, year: submittableRegistrationYear("june"), status: "submitted", feeAmountPennies: 0 },
      { memberId: owing, year: submittableRegistrationYear("june"), status: "draft", feeAmountPennies: 0 },
    ]);

    expect(await who({ ukcp: ["registered"] })).toEqual([renewed, owing].sort());
    expect(await who({ ukcp: ["renewal_outstanding"] })).toEqual([owing]);
    expect(await who({ ukcp: ["not_registered"] })).toEqual([unregistered]);

    const emails = { id: await person("emails@example.com"), role: "emails_admin" as const };
    expect(await savedViews.createSavedView(emails, { name: "Registrants", filter: { ukcp: ["registered"], attended: ["conference"] } })).not.toBeNull();
    await expect(savedViews.createSavedView(emails, { name: "Renewal outstanding", filter: { ukcp: ["renewal_outstanding"] } })).rejects.toThrow(/access/);
  });

  it("UKCP status: Renewal outstanding counts each person's year in their own round", async () => {
    // 15 July 2026: the June round's 2026 year (to 31 May) has finished; the
    // October round's 2026 year runs to 30 September, so its finished year is 2025.
    const july = new Date("2026-07-15T12:00:00Z");
    const juneRenewed = await person("june-renewed@example.com", { ukcpRegistered: true });
    const juneOwing = await person("june-owing@example.com", { ukcpRegistered: true });
    const octoberRenewed = await person("october-renewed@example.com", { ukcpRegistered: true, ukcpRound: "october" });
    const octoberOwing = await person("october-owing@example.com", { ukcpRegistered: true, ukcpRound: "october" });
    await db.insert(schema.accreditationSubmissions).values([
      { memberId: juneRenewed, year: 2026, status: "submitted", feeAmountPennies: 0 },
      { memberId: juneOwing, year: 2025, status: "approved", feeAmountPennies: 0 },
      { memberId: octoberRenewed, year: 2025, round: "october", status: "approved", feeAmountPennies: 0 },
      { memberId: octoberOwing, year: 2026, round: "october", status: "draft", feeAmountPennies: 0 },
    ]);
    const outstanding = async (now: Date) =>
      (await members.queryPeople(now))
        .filter((p) => matchesPeopleFilter(p, { ...EMPTY_PEOPLE_FILTERS, ukcp: ["renewal_outstanding"] }))
        .map((p) => p.id)
        .sort();

    expect(await outstanding(july)).toEqual([juneOwing, octoberOwing].sort());
    // 12 October 2026: the October round's 2026 year has finished too, and
    // its 2025 renewal no longer answers for it.
    expect(await outstanding(new Date("2026-10-12T12:00:00Z"))).toEqual([juneOwing, octoberRenewed, octoberOwing].sort());
  });
});

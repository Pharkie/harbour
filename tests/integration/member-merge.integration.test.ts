import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Duplicate detection + the transactional merge: re-point history, dedupe the
// unique-keyed tables, drop the merged record's singular rows, soft-delete it.
describe.skipIf(!hasDb)("member merge (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-merge.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-merge.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("detects groups linked by a shared (normalised) name", async () => {
    // Email is globally unique, so duplicates surface by name (case/space-insensitive).
    await db.insert(schema.members).values([
      { email: "a1@example.com", firstName: "Ann", lastName: "Smith" },
      { email: "a2@example.com", firstName: "ann", lastName: " smith " }, // same normalised name
      { email: "a3@example.com", firstName: "Zed", lastName: "Jones" }, // no dup
    ]);
    const groups = await svc.findDuplicateGroups(admin);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members).toHaveLength(2);
    expect(groups[0]!.reason).toBe("name");
  });

  it("re-points history, dedupes unique tables, drops singular rows, soft-deletes", async () => {
    const [keep] = await db.insert(schema.members).values({ email: "keep@example.com", firstName: "Sam", lastName: "Jones" }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "gone@example.com", firstName: "Sam", lastName: "Jones" }).returning();

    // History (re-point, no dedupe): a donation on each.
    await db.insert(schema.contributions).values([
      { memberId: keep!.id, type: "donation", amountPennies: 1000, status: "succeeded" },
      { memberId: gone!.id, type: "donation", amountPennies: 2000, status: "succeeded" },
    ]);

    // Affiliations: a shared institution+kind (must dedupe) + a unique one (moves).
    const [instA] = await db.insert(schema.institutions).values({ name: "Inst A" }).returning();
    const [instB] = await db.insert(schema.institutions).values({ name: "Inst B" }).returning();
    await db.insert(schema.memberAffiliations).values([
      { memberId: keep!.id, institutionId: instA!.id, kind: "trained" },
      { memberId: gone!.id, institutionId: instA!.id, kind: "trained" }, // collides → dropped
      { memberId: gone!.id, institutionId: instB!.id, kind: "current" }, // unique → moves
    ]);

    // Registrations: same year on both (dedupe) + a unique year (moves).
    await db.insert(schema.accreditationSubmissions).values([
      { feeAmountPennies: 5500, memberId: keep!.id, year: 2024, status: "approved" },
      { feeAmountPennies: 5500, memberId: gone!.id, year: 2024, status: "draft" }, // collides → dropped
      { feeAmountPennies: 5500, memberId: gone!.id, year: 2023, status: "submitted" }, // unique → moves
    ]);

    // Singular rows on the merged record (dropped): a credential.
    await db.insert(schema.authCredentials).values({ memberId: gone!.id, type: "password", hashedPassword: "x" });
    // A note on the merged record (moves).
    await db.insert(schema.memberNotes).values({ memberId: gone!.id, body: "note on gone" });

    await svc.mergeMembers(admin, keep!.id, gone!.id);

    // Both donations now on the survivor.
    const contribs = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, keep!.id));
    expect(contribs).toHaveLength(2);

    // Affiliations: survivor has trained@A (kept) + current@B (moved) = 2; none left on gone.
    const aff = await db.select().from(schema.memberAffiliations).where(eq(schema.memberAffiliations.memberId, keep!.id));
    expect(aff).toHaveLength(2);
    const goneAff = await db.select().from(schema.memberAffiliations).where(eq(schema.memberAffiliations.memberId, gone!.id));
    expect(goneAff).toHaveLength(0);

    // Registrations: 2024 (survivor's kept), 2023 (moved) = 2; the merged 2024 dropped.
    const subs = await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.memberId, keep!.id));
    expect(subs.map((s) => s.year).sort()).toEqual([2023, 2024]);
    const keep2024 = subs.find((s) => s.year === 2024)!;
    expect(keep2024.status).toBe("approved"); // survivor's row, not the merged draft

    // Merged credential dropped.
    const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, gone!.id));
    expect(creds).toHaveLength(0);

    // Notes: the moved note + the audit note, both on the survivor.
    const notes = await db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, keep!.id));
    expect(notes.length).toBe(2);
    expect(notes.some((n) => n.body.includes("Merged in duplicate"))).toBe(true);

    // Merged is soft-deleted; survivor is not.
    const [g] = await db.select().from(schema.members).where(eq(schema.members.id, gone!.id));
    expect(g!.deletedAt).not.toBeNull();
    const [k] = await db.select().from(schema.members).where(eq(schema.members.id, keep!.id));
    expect(k!.deletedAt).toBeNull();
  });

  // 🛑 A MERGE THAT LEFT THE PERSON'S PLACES BEHIND. `event_tickets` was not in
  // the re-point list, so the merged record's bookings, and the CPD attendance
  // they carry, stayed on a deleted record: the survivor's certificate for a
  // day they were in the room was simply gone.
  it("lets an imported unsubscribe with no date of its own bind nobody who said yes on a date", async () => {
    const yes = new Date("2026-03-01T00:00:00Z");
    const [keep] = await db.insert(schema.members).values({ email: "yes@example.com", firstName: "Sam", lastName: "Jones", marketingOptIn: true, marketingOptInAt: yes }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "undated@example.com", firstName: "Sam", lastName: "Jones", marketingOptIn: false, marketingOptInSource: "import:mailchimp-unsubscribed-undated", unsubscribedAt: new Date() }).returning();
    await svc.mergeMembers(admin, keep!.id, gone!.id);
    const [after] = await db.select().from(schema.members).where(eq(schema.members.id, keep!.id));
    expect(after).toMatchObject({ marketingOptIn: true, unsubscribedAt: null });
  });

  const YES = { marketingOptIn: true, marketingOptInAt: new Date("2026-02-01T00:00:00Z"), marketingOptInSource: "mailing-list:home" };
  const NEVER = { marketingOptIn: false };
  const answerAfterMerge = async (kept: object, gone: object, newsletterOff?: "kept" | "gone") => {
    const [keep] = await db.insert(schema.members).values({ email: "k@example.com", firstName: "Sam", lastName: "Jones", ...kept }).returning();
    const [other] = await db.insert(schema.members).values({ email: "o@example.com", firstName: "Sam", lastName: "Jones", ...gone }).returning();
    if (newsletterOff) await db.insert(schema.memberEmailPrefs).values({ memberId: (newsletterOff === "kept" ? keep : other)!.id, category: "newsletter" });
    await svc.mergeMembers(admin, keep!.id, other!.id);
    const [a] = await db.select().from(schema.members).where(eq(schema.members.id, keep!.id));
    return { marketingOptIn: a!.marketingOptIn, marketingOptInAt: a!.marketingOptInAt, marketingOptInSource: a!.marketingOptInSource };
  };

  it.each<[string, object]>([
    ["never asked", NEVER],
    ["imported with no consent record", { marketingOptIn: false, marketingOptInSource: "import:wordpress:no-consent-record" }],
    ["holding only an unproved tick", { marketingOptIn: true, marketingOptInSource: "join:unproven" }],
  ])("carries a newsletter yes, its date and source, to a record %s", async (_case, kept) => {
    expect(await answerAfterMerge(kept, YES)).toEqual(YES);
  });

  it.each<[string, object, object, ("kept" | "gone")?]>([
    ["the kept record said no", { ...NEVER, unsubscribedAt: new Date() }, YES],
    ["the kept record turned Newsletter off", NEVER, YES, "kept"],
    ["the merged record turned Newsletter off", NEVER, YES, "gone"],
    ["the merged record said no", NEVER, { ...YES, marketingOptIn: false, unsubscribedAt: new Date() }],
    ["the kept record is archived", { ...NEVER, filingState: "archived" }, YES],
    ["the kept record holds an earlier answer", { ...NEVER, marketingOptInAt: new Date("2025-01-01T00:00:00Z") }, YES],
    ["the merged record's tick was never proved", NEVER, { marketingOptIn: true, marketingOptInSource: "join:unproven" }],
    ["the merged record's yes has no source", NEVER, { marketingOptIn: true }],
  ])("carries no yes when %s", async (_case, kept, gone, off) => {
    expect((await answerAfterMerge(kept, gone, off)).marketingOptIn).toBe(false);
  });

  it.each([
    ["the merged record's, when later", "2026-02-01", "2026-03-01", null, "2026-03-01"],
    ["the kept record's, when later", "2026-03-01", "2026-02-01", null, "2026-03-01"],
    ["not one a later refusal overtook", null, "2026-02-01", "2026-03-01", null],
  ])("keeps the later newsletter yes: %s", async (_case, kept, gone, refused, expected) => {
    const at = (d: string | null) => (d ? new Date(`${d}T00:00:00Z`) : null);
    const [keep] = await db.insert(schema.members).values({ email: "k@example.com", firstName: "Sam", lastName: "Jones", newsletterOptInAt: at(kept) }).returning();
    const [other] = await db.insert(schema.members).values({ email: "o@example.com", firstName: "Sam", lastName: "Jones", newsletterOptInAt: at(gone), unsubscribedAt: at(refused) }).returning();
    await svc.mergeMembers(admin, keep!.id, other!.id);
    const [after] = await db.select().from(schema.members).where(eq(schema.members.id, keep!.id));
    expect(after!.newsletterOptInAt).toEqual(at(expected));
  });

  it("moves the merged record's places at events, and the CPD they carry", async () => {
    const cpd = await import("../../src/services/cpd-certificates.js");
    const [keep] = await db.insert(schema.members).values({ email: "keep3@example.com", firstName: "Ana", lastName: "Seat" }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "gone3@example.com", firstName: "Ana", lastName: "Seat" }).returning();
    const [ev] = await db.insert(schema.events).values({ title: "Merged CPD day", slug: "merged-cpd-day", startsAt: new Date(Date.now() - 86_400_000), cpdHours: 3 }).returning();
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: gone!.id, attendeeEmail: "gone3@example.com" });

    await svc.mergeMembers(admin, keep!.id, gone!.id);

    const seats = await db.select({ memberId: schema.eventTickets.memberId }).from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev!.id));
    expect(seats).toEqual([{ memberId: keep!.id }]);
    expect((await cpd.listOwnCpdCertificates({ id: keep!.id, role: "member" })).map((c) => c.eventId)).toEqual([ev!.id]);
  });

  // Tables with a unique key over the member: the survivor's row wins, the
  // merged record's colliding row goes, and the rest move. A plain re-point
  // of these threw on the index and rolled the whole merge back.
  it("merges two records that hold the same row in a unique-keyed table", async () => {
    const [keep] = await db.insert(schema.members).values({ email: "keep4@example.com", firstName: "Ben", lastName: "Both" }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "gone4@example.com", firstName: "Ben", lastName: "Both" }).returning();
    const [ev1] = await db.insert(schema.events).values({ title: "Spoke at both", slug: "spoke-at-both", startsAt: new Date(Date.now() - 86_400_000) }).returning();
    const [ev2] = await db.insert(schema.events).values({ title: "Hosted one", slug: "hosted-one", startsAt: new Date(Date.now() - 86_400_000) }).returning();
    // The same imported campaign reached both addresses.
    await db.insert(schema.memberCommunications).values([
      { memberId: keep!.id, subject: "Spring news", externalRef: "mailchimp:spring" },
      { memberId: gone!.id, subject: "Spring news", externalRef: "mailchimp:spring" },
      { memberId: gone!.id, subject: "A letter" },
    ]);
    // Linked as a speaker on the same event under both records.
    await db.insert(schema.eventPeople).values([
      { eventId: ev1!.id, memberId: keep!.id, role: "speaker" },
      { eventId: ev1!.id, memberId: gone!.id, role: "speaker" },
      { eventId: ev2!.id, memberId: gone!.id, role: "host" },
    ]);
    // Opted out of different categories under each: both refusals stand.
    await db.insert(schema.memberEmailPrefs).values([
      { memberId: keep!.id, category: "events" },
      { memberId: gone!.id, category: "events" },
      { memberId: gone!.id, category: "journal" },
    ]);

    await svc.mergeMembers(admin, keep!.id, gone!.id);

    const comms = await db.select({ subject: schema.memberCommunications.subject }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, keep!.id));
    expect(comms.map((c) => c.subject).sort()).toEqual(["A letter", "Spring news"]);
    const links = await db.select({ eventId: schema.eventPeople.eventId }).from(schema.eventPeople).where(eq(schema.eventPeople.memberId, keep!.id));
    expect(links.map((l) => l.eventId).sort()).toEqual([ev1!.id, ev2!.id].sort());
    const prefs = await db.select({ category: schema.memberEmailPrefs.category }).from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, keep!.id));
    expect(prefs.map((p) => p.category).sort()).toEqual(["events", "journal"]);
  });

  it("moves a Gift Aid declaration with the gift it covers, and drops the merged record's sign-in material", async () => {
    const [keep] = await db.insert(schema.members).values({ email: "keep5@example.com", firstName: "Cal", lastName: "Gift" }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "gone5@example.com", firstName: "Cal", lastName: "Gift" }).returning();
    const [gift] = await db.insert(schema.contributions).values({ memberId: gone!.id, type: "donation", amountPennies: 2500, status: "succeeded" }).returning();
    await db.insert(schema.giftAidDeclarations).values({ contributionId: gift!.id, memberId: gone!.id, declarantName: "Cal Gift", declarantAddress: "1 High Street" });
    await db.insert(schema.memberTwoFactor).values({ memberId: gone!.id, secret: "x" });
    await db.insert(schema.twoFactorBackupCodes).values({ memberId: gone!.id, codeHash: "x" });

    await svc.mergeMembers(admin, keep!.id, gone!.id);

    const [declaration] = await db.select({ memberId: schema.giftAidDeclarations.memberId }).from(schema.giftAidDeclarations).where(eq(schema.giftAidDeclarations.contributionId, gift!.id));
    expect(declaration!.memberId).toBe(keep!.id);
    expect(await db.select().from(schema.memberTwoFactor).where(eq(schema.memberTwoFactor.memberId, gone!.id))).toEqual([]);
    expect(await db.select().from(schema.twoFactorBackupCodes).where(eq(schema.twoFactorBackupCodes.memberId, gone!.id))).toEqual([]);
  });

  it("copies chosen profile fields from the merged record", async () => {
    const [keep] = await db.insert(schema.members).values({ email: "keep2@example.com", firstName: "Lee", lastName: "Park", bio: "" }).returning();
    const [gone] = await db.insert(schema.members).values({ email: "gone2@example.com", firstName: "Lee", lastName: "Park", bio: "Better bio" }).returning();
    await svc.mergeMembers(admin, keep!.id, gone!.id, ["bio"]);
    const [k] = await db.select().from(schema.members).where(eq(schema.members.id, keep!.id));
    expect(k!.bio).toBe("Better bio");
  });

  it("rejects a self-merge and an unknown record", async () => {
    const [m] = await db.insert(schema.members).values({ email: "z@example.com", firstName: "Z", lastName: "Z" }).returning();
    await expect(svc.mergeMembers(admin, m!.id, m!.id)).rejects.toThrow();
    await expect(svc.mergeMembers(admin, m!.id, "00000000-0000-0000-0000-0000000000ff")).rejects.toThrow();
    // Untouched.
    const [still] = await db.select().from(schema.members).where(eq(schema.members.id, m!.id));
    expect(still!.deletedAt).toBeNull();
  });

  it("detection ignores already soft-deleted members", async () => {
    const [a] = await db.insert(schema.members).values({ email: "d1@example.com", firstName: "Dee", lastName: "Lee" }).returning();
    await db.insert(schema.members).values({ email: "d2@example.com", firstName: "Dee", lastName: "Lee", deletedAt: sql`now()` });
    const groups = await svc.findDuplicateGroups(admin);
    // The only other "Dee Lee" is soft-deleted, so 'a' has no active duplicate.
    expect(groups.filter((g) => g.members.some((m) => m.id === a!.id))).toHaveLength(0);
  });
});

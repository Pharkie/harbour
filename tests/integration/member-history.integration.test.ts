import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

const hasDb = await testDbAvailable();

// getMemberHistory — ONE ledger (§82). It replaced getMemberTimeline, which fed a
// "Timeline" fold whose contents were the union of the four folds beneath it,
// beside a rail drawer called "Record activity". What this file holds is the two
// halves of the fix: every kind lands in the ledger with a GROUP on it (so the
// chips come from the data), and the things that live elsewhere stay out of it.
describe.skipIf(!hasDb)("member history ledger (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/members.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const };
  // People-READ without people-write. Record changes are gated on write, so this
  // actor is how we prove the ledger narrows instead of widening the audit trail.
  const readOnly = { id: "00000000-0000-0000-0000-0000000000b3", role: "events_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/members.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("merges every kind into one descending feed, each row carrying its group", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "tl@example.com", firstName: "Tim", lastName: "Line", createdAt: new Date("2020-01-01T00:00:00Z") })
      .returning();

    await db.insert(schema.contributions).values({ memberId: m!.id, type: "subscription", amountPennies: 5000, status: "succeeded", createdAt: new Date("2021-03-01T00:00:00Z") });

    const [ev] = await db.insert(schema.events).values({ slug: "conf-22", title: "Conference 2022", startsAt: new Date("2022-09-01T09:00:00Z") }).returning();
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: m!.id, attended: true, attendedAt: new Date("2022-09-01T17:00:00Z"), createdAt: new Date("2022-07-01T00:00:00Z") });

    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: m!.id, year: 2024, status: "submitted", updatedAt: new Date("2024-05-15T00:00:00Z") });

    await db.insert(schema.memberCommunications).values({ memberId: m!.id, subject: "June newsletter", kind: "broadcast", sentAt: new Date("2025-06-12T00:00:00Z") });

    const h = await svc.getMemberHistory(admin, m!.id);

    // Newest first, strictly.
    const ts = h.map((e) => Date.parse(e.when));
    expect(ts).toEqual([...ts].sort((a, b) => b - a));

    // The GROUPS are what the chips are built from, so this is the contract the
    // record reads. Adding a kind to the service adds a chip; there is no second
    // list to keep in step.
    expect(new Set(h.map((e) => e.group))).toEqual(new Set(["membership", "events", "cpd", "emails"]));

    expect(h.find((e) => e.group === "emails")!.detail).toBe("June newsletter");
    expect(h.find((e) => e.group === "events")!.detail).toBe("Conference 2022 · attended");
    expect(h.find((e) => e.group === "cpd")!.detail).toBe("Registration 2023/24 · submitted");
    // Every row states its kind, because the row IS `date · kind · detail`.
    expect(h.every((e) => e.kind.length > 0)).toBe(true);
  });

  it("🛑 leaves out what lives somewhere else — money and staff notes", async () => {
    const [m] = await db.insert(schema.members).values({ email: "x@example.com", firstName: "X", lastName: "Y" }).returning();
    // A donation and an article purchase are MONEY, and Payments owns money (§45).
    await db.insert(schema.contributions).values({ memberId: m!.id, type: "donation", amountPennies: 2500, status: "succeeded" });
    await db.insert(schema.contributions).values({ memberId: m!.id, type: "article_purchase", amountPennies: 500, status: "succeeded" });
    // A staff note has its own drawer, where it can be written as well as read.
    await db.insert(schema.memberNotes).values({ memberId: m!.id, body: "Spoke about renewal.", author: "Officer" });

    const h = await svc.getMemberHistory(admin, m!.id);
    const details = h.map((e) => e.detail).join(" | ");
    expect(details).not.toContain("Donation");
    expect(details).not.toContain("Journal article");
    expect(details).not.toContain("Spoke about renewal");
    // Never a member, so not even a Joined row: nothing of theirs lands here.
    expect(h).toEqual([]);
  });

  it("🛑 says Joined the <organisation> only for someone who joined, dated by their first membership", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    const madeAt = new Date("2024-02-01T00:00:00Z");

    // A guest speaker's contact record: no membership at all.
    const [contact] = await db.insert(schema.members).values({ email: "guest@example.com", firstName: "Gus", lastName: "Speaker", filingState: "contact", createdAt: madeAt }).returning();
    // An unfinished join: a pending row that never started.
    const [abandoned] = await db.insert(schema.members).values({ email: "half@example.com", firstName: "Hal", lastName: "Fway", createdAt: madeAt }).returning();
    await db.insert(schema.memberships).values({ memberId: abandoned!.id, tierId: tier!.id, status: "pending" });
    // A member since 1995, whose record was made by the import years later.
    const [member] = await db.insert(schema.members).values({ email: "since@example.com", firstName: "Sin", lastName: "Ce", createdAt: madeAt }).returning();
    const joined = new Date("1995-09-01T00:00:00Z");
    await db.insert(schema.memberships).values({ memberId: member!.id, tierId: tier!.id, status: "active", startedAt: joined });

    const joinedRows = async (id: string) => (await svc.getMemberHistory(admin, id)).filter((e) => e.detail === `Joined the ${ORG_SHORT_NAME}`);
    expect(await joinedRows(contact!.id), "a contact never joined").toEqual([]);
    expect(await joinedRows(abandoned!.id), "an unfinished join never started").toEqual([]);
    const rows = await joinedRows(member!.id);
    expect(rows).toHaveLength(1);
    expect(Date.parse(rows[0]!.when)).toBe(joined.getTime());
  });

  it("🛑 record changes need people:WRITE — the ledger narrows rather than widening the trail", async () => {
    const [m] = await db.insert(schema.members).values({ email: "a@example.com", firstName: "A", lastName: "B" }).returning();
    await db.insert(schema.auditLog).values({
      actorLabel: "A. Knowles",
      action: "member.profile_updated",
      subjectId: m!.id,
      subjectLabel: "A B",
    });

    const asAdmin = await svc.getMemberHistory(admin, m!.id);
    expect(asAdmin.some((e) => e.group === "changes")).toBe(true);
    expect(asAdmin.find((e) => e.group === "changes")!.detail).toContain("A. Knowles");

    // events_admin holds people:read and not people:write. It sees the member's
    // own history and none of the trail — so no Record changes chip appears.
    const asReadOnly = await svc.getMemberHistory(readOnly, m!.id);
    expect(asReadOnly.some((e) => e.group === "changes")).toBe(false);
  });

  // 🛑 EACH SOURCE FOLLOWS ITS ROW OF THE AGREED MATRIX (HISTORY_ACCESS in
  // services/members-history.ts). The Events admin reads the
  // events; the Emails admin the emails sent and the events attended, not the
  // joining date (Membership, beyond "tier, status, country"), the payments or
  // the UKCP work. tests/integration/person-record-access derives the same from
  // the table for every role; this is the same answer in the rows' own words.
  describe("what each role reads of one person's history", () => {
    const WRITE = ["membership", "emails", "events", "cpd", "changes"];
    // `fee`: the registration fee is the UKCP file's, which the Membership
    // secretary (`registration_admin`) does not read; where the submission got
    // to is the registration status, which it keeps. Every role is covered,
    // from the table, by person-record-access.integration.test.ts.
    const cases: { role: "superadmin" | "registration_admin" | "events_admin" | "emails_admin"; groups: string[]; joined: boolean; emails: boolean; fee: boolean }[] = [
      { role: "superadmin", groups: WRITE, joined: true, emails: true, fee: true },
      { role: "registration_admin", groups: WRITE, joined: true, emails: true, fee: false },
      { role: "events_admin", groups: ["events"], joined: false, emails: false, fee: false },
      { role: "emails_admin", groups: ["emails", "events"], joined: false, emails: true, fee: false },
    ];

    async function arrange() {
      const [m] = await db.insert(schema.members).values({ email: "roles@example.com", firstName: "Rho", lastName: "Les" }).returning();
      const id = m!.id;
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
      await db.insert(schema.memberships).values({ memberId: id, tierId: tier!.id, status: "active", startedAt: new Date("2019-04-01T00:00:00Z") });
      await db.insert(schema.contributions).values({ memberId: id, type: "subscription", amountPennies: 9000, status: "succeeded" });
      await db.insert(schema.contributions).values({ memberId: id, type: "registration_fee", amountPennies: 5500, status: "succeeded" });
      await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: id, year: 2026, status: "approved" });
      await db.insert(schema.memberCommunications).values({ memberId: id, subject: "About your complaint", kind: "transactional", sentAt: new Date() });
      const [conf] = await db.insert(schema.events).values({ slug: "h-conf", title: "Annual Conference", category: "conference", startsAt: new Date("2027-06-01T09:00:00Z") }).returning();
      const [shop] = await db.insert(schema.events).values({ slug: "h-shop", title: "Spring Workshop", category: "workshop", startsAt: new Date("2027-03-01T09:00:00Z") }).returning();
      await db.insert(schema.eventTickets).values([
        { eventId: conf!.id, memberId: id },
        { eventId: shop!.id, memberId: id },
      ]);
      await db.insert(schema.auditLog).values({ actorLabel: "A. Knowles", action: "member.profile_updated", subjectId: id, subjectLabel: "Rho Les" });
      return id;
    }

    it.each(cases)("$role", async ({ role, groups, joined, emails, fee }) => {
      const id = await arrange();
      const h = await svc.getMemberHistory({ id: "00000000-0000-0000-0000-0000000000c1", role }, id);
      const details = h.map((e) => e.detail).join(" | ");
      expect(new Set(h.map((e) => e.group))).toEqual(new Set(groups));
      expect(details.includes(`Joined the ${ORG_SHORT_NAME}`)).toBe(joined);
      // Both are bookings, which is attendance: every role here reads them.
      expect(details).toContain("Annual Conference");
      expect(details).toContain("Spring Workshop");
      const full = groups.includes("cpd");
      expect(details.includes("Membership payment")).toBe(full);
      expect(details.includes("Registration fee")).toBe(fee);
      expect(details.includes("Registration 2025/26")).toBe(full);
      expect(details.includes("About your complaint")).toBe(emails);
    });

    it("says the same through the API route", async () => {
      const id = await arrange();
      const route = (await import("../../src/pages/api/members/[id]/history.ts")) as { GET: (ctx: unknown) => Promise<Response> };
      const get = async (role: string) => {
        const res = await route.GET({ params: { id }, locals: { actor: { id: "00000000-0000-0000-0000-0000000000c1", role } } });
        return ((await res.json()) as { history: { group: string }[] }).history;
      };
      expect((await get("events_admin")).some((e) => e.group === "emails" || e.group === "cpd")).toBe(false);
      expect((await get("emails_admin")).some((e) => e.group === "cpd")).toBe(false);
      expect((await get("emails_admin")).some((e) => e.group === "emails")).toBe(true);
      expect((await get("superadmin")).some((e) => e.group === "emails")).toBe(true);
    });
  });

  it("rejects an unknown member", async () => {
    await expect(svc.getMemberHistory(admin, "00000000-0000-0000-0000-0000000000ff")).rejects.toThrow();
  });
});

// Spec §2's profile activity history — what this person has done with the
// Society's events, read from the person's end. Three tables, one query
// (services/member-activity.ts), and the words in lib/member-activity.ts.
describe.skipIf(!hasDb)("member event activity (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/members.js");
  let activity: typeof import("../../src/services/member-activity.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/members.js");
    activity = await import("../../src/services/member-activity.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const anEvent = async (slug: string, title: string, startsAt: string, organiser?: string) => {
    const id = (await db.insert(schema.events).values({ slug, title, startsAt: new Date(startsAt) }).returning())[0]!.id;
    // The organiser list, which is what the record reads.
    if (organiser) await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: id, memberId: organiser, position: 0 });
    return id;
  };

  it("gathers what one person did, across the three tables, newest first", async () => {
    const [m] = await db.insert(schema.members).values({ email: "act@example.com", firstName: "Rezgar", lastName: "Mohammadi" }).returning();

    const talk = await anEvent("talk-19", "Wonder, dread, attunement", "2019-03-04T18:00:00Z");
    const conf = await anEvent("conf-26", "Society Annual Conference 2026", "2026-11-14T09:00:00Z");
    const workshop = await anEvent("ws-26", "Working with endings", "2026-06-10T10:00:00Z");
    const hosted = await anEvent("sem-25", "Reading group: Being and Time", "2025-02-11T19:00:00Z");
    // Organised: the event's organiser list, not a role, and it belongs in the same list.
    await anEvent("org-24", "Autumn study day", "2024-10-05T10:00:00Z", m!.id);

    await db.insert(schema.eventPeople).values([
      { eventId: talk, memberId: m!.id, role: "speaker", position: 0 },
      { eventId: conf, memberId: m!.id, role: "speaker", position: 0 },
      { eventId: hosted, memberId: m!.id, role: "host", position: 0 },
    ]);
    await db.insert(schema.eventTickets).values({ eventId: workshop, memberId: m!.id, attended: true, attendedAt: new Date("2026-06-10T16:00:00Z") });

    const rows = await activity.memberEventActivity(m!.id);
    expect(rows.map((r) => r.detail)).toEqual([
      "Society Annual Conference 2026 · speaker",
      "Working with endings · attended",
      "Reading group: Being and Time · host",
      "Autumn study day · host",
      "Wonder, dread, attunement · speaker",
    ]);
    expect(rows.every((r) => r.eventId.length === 36)).toBe(true);
  });

  it("🛑 a cancelled booking says so — it is neither attended nor booked", async () => {
    // `attended` defaults to true for every holder once an event passes, so a
    // place cancelled in advance and never freed reads as attendance unless the
    // cancellation is tested first. This is the row that proves it is.
    const [m] = await db.insert(schema.members).values({ email: "cx@example.com", firstName: "C", lastName: "X" }).returning();
    const ev = await anEvent("gone", "Winter lecture", "2026-01-20T18:00:00Z");
    await db.insert(schema.eventTickets).values({
      eventId: ev,
      memberId: m!.id,
      attended: true,
      attendedAt: new Date("2026-01-20T20:00:00Z"),
      cancelledAt: new Date("2026-01-05T09:00:00Z"),
      cancellationReason: "Could not travel",
    });

    const rows = await activity.memberEventActivity(m!.id);
    expect(rows.map((r) => r.detail)).toEqual(["Winter lecture · booking cancelled"]);
  });

  it("holds a place on an event still to come as booked", async () => {
    const [m] = await db.insert(schema.members).values({ email: "fu@example.com", firstName: "F", lastName: "U" }).returning();
    const ev = await anEvent("ahead", "Conference 2099", "2099-05-01T09:00:00Z");
    await db.insert(schema.eventTickets).values({ eventId: ev, memberId: m!.id });

    expect((await activity.memberEventActivity(m!.id)).map((r) => r.kind)).toEqual(["booked"]);
  });

  it("🛑 says what the event's register says about each place, including one nobody marked", async () => {
    // THE REVIEW FINDING (Naomi Aldridge, "Heidegger in the consulting room").
    // A past place nobody marked holds `attended = false, attended_at = null`
    // until somebody opens the event's CPD certificates. The Attendees tab
    // counts it as Attended; the history, reading the column, said "booked".
    // Asked of BOTH screens' services here, so they cannot drift apart again.
    const attendees = await import("../../src/services/event-attendees.js");
    const [unmarked] = await db.insert(schema.members).values({ email: "un@example.com", firstName: "Naomi", lastName: "Unmarked" }).returning();
    const [noShow] = await db.insert(schema.members).values({ email: "ns@example.com", firstName: "Nat", lastName: "Noshow" }).returning();
    const [ev] = await db
      .insert(schema.events)
      .values({ slug: "heidegger", title: "Heidegger in the consulting room", startsAt: new Date("2026-07-22T17:30:00Z"), endsAt: new Date("2026-07-22T19:00:00Z") })
      .returning();
    await db.insert(schema.eventTickets).values([
      { eventId: ev!.id, memberId: unmarked!.id, attended: false, attendedAt: null, createdAt: new Date("2026-07-01T08:15:00Z") },
      { eventId: ev!.id, memberId: noShow!.id, attended: false, attendedAt: new Date("2026-07-23T09:00:00Z"), createdAt: new Date("2026-07-02T10:00:00Z") },
    ]);
    const now = new Date("2026-09-24T12:00:00Z");

    const register = await attendees.listAttendees(admin, ev!.id, now);
    const onRegister = (memberId: string) => register!.rows.find((r) => r.memberId === memberId)!.attended;
    const onHistory = async (memberId: string) => (await activity.memberEventActivity(memberId, now)).map((r) => r.detail);

    expect(onRegister(unmarked!.id)).toBe(true);
    expect(await onHistory(unmarked!.id)).toEqual(["Heidegger in the consulting room · attended"]);

    expect(onRegister(noShow!.id)).toBe(false);
    expect(await onHistory(noShow!.id)).toEqual(["Heidegger in the consulting room · booked"]);
  });

  it("🛑 dates attendance by the event, and opening its CPD certificates does not move it", async () => {
    // Each row is dated the day it happened. Opening the certificates stamps
    // every undecided place (with the event's end, the default's mark), and
    // the history dates it by the event all the same.
    const certs = await import("../../src/services/cpd-certificates.js");
    const [m] = await db.insert(schema.members).values({ email: "dt@example.com", firstName: "Naomi", lastName: "Dated" }).returning();
    const startsAt = new Date("2026-07-22T17:30:00Z");
    const [ev] = await db
      .insert(schema.events)
      .values({ slug: "dated", title: "Heidegger in the consulting room", startsAt, endsAt: new Date("2026-07-22T19:00:00Z") })
      .returning();
    const bookedAt = new Date("2026-07-01T08:15:00Z");
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: m!.id, createdAt: bookedAt });
    const now = new Date("2026-09-24T12:00:00Z");

    const before = await activity.memberEventActivity(m!.id, now);
    expect(before.map((r) => [r.kind, r.at.toISOString()])).toEqual([["attended", startsAt.toISOString()]]);

    await certs.materializeAttendanceDefaults(ev!.id, now);
    const [stamped] = await db.select({ attendedAt: schema.eventTickets.attendedAt }).from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev!.id));
    expect(stamped!.attendedAt?.toISOString()).toBe("2026-07-22T19:00:00.000Z");

    const after = await activity.memberEventActivity(m!.id, now);
    expect(after.map((r) => [r.kind, r.at.toISOString()])).toEqual([["attended", startsAt.toISOString()]]);
  });

  it("answers nothing for a member with nothing, and for a bad id", async () => {
    const [m] = await db.insert(schema.members).values({ email: "no@example.com", firstName: "N", lastName: "O" }).returning();
    expect(await activity.memberEventActivity(m!.id)).toEqual([]);
    expect(await activity.memberEventActivity("not-a-uuid")).toEqual([]);
  });

  it("🛑 every event row on the record is a door to the event", async () => {
    const [m] = await db.insert(schema.members).values({ email: "dr@example.com", firstName: "D", lastName: "R" }).returning();
    const ev = await anEvent("door", "Spring seminar", "2026-04-01T18:00:00Z", m!.id);
    await db.insert(schema.eventTickets).values({ eventId: ev, memberId: m!.id, attended: false });

    const h = await svc.getMemberHistory(admin, m!.id);
    const rows = h.filter((e) => e.group === "events");
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.href === `/admin/events/${ev}`)).toBe(true);
    // One id per fact, so two rows about one event are two rows and not one.
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });

  it("leaves a guest's ticket off every member's record", async () => {
    const [m] = await db.insert(schema.members).values({ email: "gm@example.com", firstName: "G", lastName: "M" }).returning();
    const ev = await anEvent("guested", "Open evening", "2026-03-01T18:00:00Z");
    await db.insert(schema.eventTickets).values({ eventId: ev, memberId: null, attendeeName: "Imogen Pellow", attendeeEmail: "imogen@example.org" });

    expect(await activity.memberEventActivity(m!.id)).toEqual([]);
  });
});

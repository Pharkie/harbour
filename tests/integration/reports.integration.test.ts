import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../../src/services/authz.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The whole value of a finance report is that the number is right. These pin the
// money rule (net = settled minus refunded) against a real ledger, and pin the
// authorization, since reports read across sections a role may not be entitled to.
describe.skipIf(!hasDb)("reports (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let reports: typeof import("../../src/services/reports.js");

  const superadmin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };
  const eventsAdmin = { id: "00000000-0000-0000-0000-0000000000e2", role: "events_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    reports = await import("../../src/services/reports.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const pay = async (o: { type: "donation" | "event_ticket"; amount: number; status?: "succeeded" | "pending" | "failed" | "refunded"; refund?: number; at?: string; note?: string }) => {
    await db.insert(schema.contributions).values({
      type: o.type,
      amountPennies: o.amount,
      status: o.status ?? "succeeded",
      refundAmountPennies: o.refund ?? null,
      refundedAt: o.refund != null ? new Date() : null,
      refundNote: o.note ?? null,
      createdAt: new Date(o.at ?? "2026-07-10T12:00:00Z"),
    });
  };

  const run = (key: Parameters<typeof reports.runReport>[1]) =>
    reports.runReport(superadmin, key, { period: { from: "2026-07-01", to: "2026-07-31" }, now: new Date("2026-07-26T00:00:00Z") });

  it("nets refunds off, instead of counting the money twice", async () => {
    await pay({ type: "donation", amount: 10000 });
    await pay({ type: "donation", amount: 5000, status: "refunded", refund: 5000 });

    const t = await run("sales");
    const donations = t.rows.find((r) => r.cells[0] === "Donations" && !r.subrow);
    expect(donations).toBeDefined();
    // Gross INCLUDES the refunded payment — it really was taken — and Net removes it.
    expect(donations!.cells[3]).toBe(15000);
    expect(donations!.cells[4]).toBe(5000);
    expect(donations!.cells[5]).toBe(10000);
  });

  it("handles a PARTIAL refund, which is the case a naive rule gets wrong", async () => {
    // Stripe reports the actual amount returned; assuming "refunded means all of it"
    // would understate income.
    await pay({ type: "event_ticket", amount: 8000, status: "refunded", refund: 3000 });
    const t = await run("sales");
    const row = t.rows.find((r) => r.cells[0] === "Event tickets" && !r.subrow)!;
    expect(row.cells[3]).toBe(8000);
    expect(row.cells[4]).toBe(3000);
    expect(row.cells[5]).toBe(5000);
  });

  it("ignores pending and failed payments — money that never arrived isn't income", async () => {
    await pay({ type: "donation", amount: 9999, status: "pending" });
    await pay({ type: "donation", amount: 8888, status: "failed" });
    const t = await run("sales");
    expect(t.rows).toHaveLength(0);
    expect(t.totals?.[5]).toBe(0);
  });

  it("only counts payments inside the period", async () => {
    await pay({ type: "donation", amount: 1000, at: "2026-06-30T22:00:00Z" }); // 23:00 BST, 30 June — out
    await pay({ type: "donation", amount: 2000, at: "2026-07-15T12:00:00Z" });
    await pay({ type: "donation", amount: 4000, at: "2026-08-01T01:00:00Z" }); // 02:00 BST, 1 August — out
    const t = await run("sales");
    expect(t.totals?.[3]).toBe(2000);
  });

  // July 2026 is BST, so a period bounded as UTC days opens at 01:00 London and
  // the first hour of the month falls into JUNE. It is money, and it is the
  // annual report. Both halves are asserted because they can only be fixed
  // together: the WHERE clause admits the payment and the `to_char` grouping
  // decides which month row it lands on.
  it("puts a payment at 00:30 London on the 1st into THIS month, not last", async () => {
    await pay({ type: "donation", amount: 1000, at: "2026-06-30T23:30:00Z" }); // 00:30 BST, 1 July
    const t = await run("sales");
    expect(t.totals?.[3]).toBe(1000);
    // Not "June 2026" — a month outside the period, which the trend chart has no
    // bar for, so the table would carry a row the chart cannot draw.
    expect(t.rows[1]!.cells[1]).toBe("July 2026");
    expect(t.trend?.reduce((a, b) => a + (b.value as number), 0)).toBe(1000);
    // The chart's axis label: three letters fit under a bar at phone width.
    expect(t.trend?.map((b) => b.label)).toEqual(["Jul"]);
  });

  it("still ends the period at midnight London on the last day", async () => {
    await pay({ type: "donation", amount: 5000, at: "2026-07-31T22:59:59.400Z" }); // 23:59:59.4 BST, 31 July
    await pay({ type: "donation", amount: 7000, at: "2026-07-31T23:00:00Z" }); // 00:00 BST, 1 August
    const t = await run("sales");
    expect(t.totals?.[3]).toBe(5000);
  });

  it("totals match the rows, so the footer can't disagree with the table", async () => {
    await pay({ type: "donation", amount: 2500 });
    await pay({ type: "event_ticket", amount: 4000, status: "refunded", refund: 1000 });
    const t = await run("sales");
    // A month is a subrow of its type, already counted in the type's row.
    const sum = (i: number) => t.rows.filter((r) => !r.subrow).reduce((a, r) => a + (r.cells[i] as number), 0);
    expect(t.totals?.[3]).toBe(sum(3));
    expect(t.totals?.[4]).toBe(sum(4));
    expect(t.totals?.[5]).toBe(sum(5));
  });

  it("flags money owed back but not yet refunded, rather than burying it in Net", async () => {
    // Stripe was dormant or refused, so the cancellation left a note. The cash is
    // still in the bank, so Net is right — but nobody should read it as income.
    await pay({ type: "event_ticket", amount: 6000, note: "Refund owed — Stripe was not configured when this was cancelled." });
    const t = await run("sales");
    expect(t.notes?.some((n) => /refund owed/i.test(n))).toBe(true);
    expect(t.notes?.some((n) => n.includes("60.00"))).toBe(true);
  });

  it("refuses a report showing what the role can't read", async () => {
    // An events admin holds no money, so Sales must be closed to them — this is
    // exactly why a report names what it shows (`needs`) and is authorized on it.
    await expect(reports.runReport(eventsAdmin, "sales")).rejects.toThrow();
    expect((await reports.visibleReports(eventsAdmin)).map((r) => r.key)).not.toContain("sales");
    // The counting reports name their own capability (staff permissions D1),
    // which the Events admin holds, so they stay open to it without the list.
    expect((await reports.visibleReports(eventsAdmin)).map((r) => r.key)).toContain("members-by-country");
  });

  // Through the service that throws. The whole matrix, report by report, is
  // tests/unit/reports.test.ts; these are the cells the staff permissions
  // plan decided, and the ones it must not touch.
  it("the counts open to the Treasurer, equality monitoring stays with the Membership secretary", async () => {
    const as = (role: string): Actor => ({ id: "00000000-0000-0000-0000-0000000000e9", role }) as Actor;
    const keys = async (role: string) => (await reports.visibleReports(as(role))).map((r) => r.key).sort();
    // Decision 8: the Treasurer gains the counting reports and the Events report.
    expect(await keys("treasurer")).toEqual(["donations-by-place", "events", "gift-aid", "members-by-country", "membership-breakdown", "membership-over-time", "sales"]);
    await expect(reports.runReport(as("treasurer"), "membership-breakdown")).resolves.toMatchObject({ key: "membership-breakdown" });
    await expect(reports.runReport(as("treasurer"), "events")).resolves.toMatchObject({ key: "events" });
    // …and none that names members.
    for (const key of ["renewals-due", "unplaced-addresses", "directory-listings", "equality-monitoring", "cpd"] as const) {
      await expect(reports.runReport(as("treasurer"), key), key).rejects.toThrow(/access/i);
    }
    // The Events and Emails admins keep the counts and lose equality monitoring.
    for (const role of ["events_admin", "emails_admin"]) {
      expect(await keys(role), role).toContain("membership-breakdown");
      expect(await keys(role), role).not.toContain("equality-monitoring");
      await expect(reports.runReport(as(role), "equality-monitoring"), role).rejects.toThrow(/access/i);
    }
    // The Membership secretary keeps it.
    await expect(reports.runReport(as("registration_admin"), "equality-monitoring")).resolves.toMatchObject({ key: "equality-monitoring" });
    // A list of the membership needs the whole list: the Emails admin's is
    // scoped to an audience's parts, and the Registration officer reads a
    // person's membership but has no list.
    for (const role of ["emails_admin", "registration_officer"]) {
      await expect(reports.runReport(as(role), "renewals-due"), role).rejects.toThrow(/access/i);
    }
  });

  it("renewals: lists WHO is due, flags manual and failing cards", async () => {
    // Deliberately a list of people rather than a count — "what am I chasing this
    // month" is answered by names, and it's the manual ones that need contacting.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000 }).returning();
    const due = async (name: string, ends: string, renewalType: "auto" | "manual", failing = false) => {
      const [m] = await db.insert(schema.members).values({ email: `${name}@example.com`, firstName: name, lastName: "Test" }).returning();
      await db.insert(schema.memberships).values({
        memberId: m!.id,
        tierId: tier!.id,
        status: "active",
        renewalType,
        currentPeriodEnd: new Date(ends),
        paymentFailedAt: failing ? new Date() : null,
      });
    };
    await due("Auto", "2026-07-15T00:00:00Z", "auto");
    await due("Manual", "2026-07-20T00:00:00Z", "manual");
    await due("Failing", "2026-07-25T00:00:00Z", "auto", true);
    await due("Later", "2027-01-01T00:00:00Z", "auto"); // outside the range

    const t = await run("renewals-due");
    expect(t.rows).toHaveLength(3);
    const stat = (label: string) => t.stats?.find((s) => s.label === label)?.value;
    expect(stat("Renewals due")).toBe(3);
    expect(stat("Manual")).toBe(2);
    expect(t.chart?.series.find((s) => s.key === "manual")?.values.reduce((sum, n) => sum + n, 0)).toBe(stat("Manual"));
    expect(stat("Card failing")).toBe(1);

    // A failing card won't renew on its own whatever the renewal type says, so it
    // must not read as a healthy auto-renewal.
    const failingRow = t.rows.find((r) => String(r.cells[0]).startsWith("Failing"));
    expect(failingRow!.cells[3]).toMatch(/card failing/i);
    expect(t.notes?.some((n) => /failing card/i.test(n))).toBe(true);

    // Sorted by renewal date, so the top of the list is what's next, and rendered
    // in the house format rather than raw ISO.
    expect(t.rows.map((r) => String(r.cells[2]).replace(" (overdue)", ""))).toEqual(["15 Jul 2026", "20 Jul 2026", "25 Jul 2026"]);
  });

  it("renewals: calls out ones that have already slipped", async () => {
    // A period end in the past on a still-active membership is overdue, not
    // upcoming. Unlabelled, the page reads as a forward schedule — which is how
    // people plan around renewals that have already lapsed.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000 }).returning();
    const [m] = await db.insert(schema.members).values({ email: "slipped@example.com", firstName: "Slipped", lastName: "Test" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", currentPeriodEnd: new Date("2026-07-01T00:00:00Z") });

    // "Now" is 26 July, so a 1 July renewal has slipped.
    const t = await run("renewals-due");
    expect(t.stats?.find((s) => s.label === "Overdue")?.value).toBe(1);
    expect(String(t.rows[0]!.cells[2])).toMatch(/overdue/i);
    expect(t.notes?.some((n) => /slipped/i.test(n))).toBe(true);
  });

  it("renewals: the DEFAULT window looks forward, so next month's renewals exist", async () => {
    // A backward default (shared with Sales) would make the headline numbers
    // wrong by construction: on 26 July, a member renewing 3 August is inside
    // "next 30 days" but outside the queried rows entirely — the office would
    // plan its chasing off an undercount.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000 }).returning();
    const [m] = await db.insert(schema.members).values({ email: "august@example.com", firstName: "August", lastName: "Renewer" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", currentPeriodEnd: new Date("2026-08-03T00:00:00Z") });

    // NO period passed — this is exactly what the index overview and a fresh page load do.
    const t = await reports.runReport(superadmin, "renewals-due", { now: new Date("2026-07-26T00:00:00Z") });
    expect(t.rows).toHaveLength(1);
    expect(t.stats?.find((s) => s.label === "Next 30 days")?.value).toBe(1);
    expect(t.period?.from).toBe("2026-07-01");
  });

  it("events: money the society KEPT after a failed refund still counts", async () => {
    // Cancelling a ticket sets cancelledAt regardless of the refund outcome. When
    // Stripe refuses (or is dormant), the payment stays succeeded and the cash stays
    // in the bank — excluding it because the SEAT was cancelled made the Events
    // report disagree with Sales about real money.
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Kept Money Konferenz", slug: "kept-money", startsAt: new Date("2026-07-12T10:00:00Z"), published: true })
      .returning();
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 4000, status: "succeeded", refundNote: "Refund owed — Stripe was not configured when this was cancelled.", createdAt: new Date("2026-07-01T00:00:00Z") })
      .returning();
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, contributionId: c!.id, cancelledAt: new Date() });

    const t = await run("events");
    const row = t.rows.find((r) => r.cells[0] === "Kept Money Konferenz")!;
    expect(row.cells[2]).toBe(0); // no seat held
    expect(row.cells[4]).toBe(4000); // but the money is still real
  });

  it("events: excludes cancelled tickets from both the count AND the income", async () => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Existential Weekend", slug: "existential-weekend", startsAt: new Date("2026-07-10T10:00:00Z"), published: true })
      .returning();

    const ticket = async (opts: { amount?: number; attended?: boolean; cancelled?: boolean; refund?: number }) => {
      let contributionId: string | null = null;
      if (opts.amount != null) {
        const [c] = await db
          .insert(schema.contributions)
          .values({
            type: "event_ticket",
            amountPennies: opts.amount,
            status: opts.refund != null ? "refunded" : "succeeded",
            refundAmountPennies: opts.refund ?? null,
            createdAt: new Date("2026-07-01T00:00:00Z"),
          })
          .returning();
        contributionId = c!.id;
      }
      await db.insert(schema.eventTickets).values({
        eventId: ev!.id,
        contributionId,
        attended: opts.attended ?? false,
        // Marked either way, as a tick or an untick on the attendee list. An
        // unmarked place on a past event counts as attended (next test).
        attendedAt: opts.attended == null ? null : new Date(),
        cancelledAt: opts.cancelled ? new Date() : null,
      });
    };

    await ticket({ amount: 5000, attended: true });
    await ticket({ amount: 5000, attended: false });
    await ticket({ amount: 5000, cancelled: true, refund: 5000 }); // must not count anywhere

    const t = await run("events");
    expect(t.rows).toHaveLength(1);
    const [, , tickets, attended, net] = t.rows[0]!.cells;
    expect(tickets).toBe(2); // not 3
    expect(attended).toBe(1);
    expect(net).toBe(10000); // not 15000, and not 10000-5000
    expect(t.stats?.find((s) => s.label === "Attended")?.hint).toMatch(/50% turnout/);
  });

  it("events: counts an unmarked place on a past event as attended, as the attendee list does", async () => {
    // `run` is dated 26 July. Once an event is over, a place nobody unticked
    // counts as attended (lib/event-attendance.ts `ticketAttended`); an untick
    // stands; an event still ahead has nobody attended yet.
    const [past] = await db.insert(schema.events).values({ title: "Over Already", slug: "over-already", startsAt: new Date("2026-07-10T10:00:00Z"), published: true }).returning();
    const [ahead] = await db.insert(schema.events).values({ title: "Still Ahead", slug: "still-ahead", startsAt: new Date("2026-07-29T10:00:00Z"), published: true }).returning();
    await db.insert(schema.eventTickets).values([
      { eventId: past!.id },
      { eventId: past!.id },
      { eventId: past!.id, attended: false, attendedAt: new Date("2026-07-11T09:00:00Z") },
      { eventId: ahead!.id },
    ]);

    const t = await run("events");
    const attended = (title: string) => t.rows.find((r) => r.cells[0] === title)!.cells[3];
    expect(attended("Over Already")).toBe(2);
    expect(attended("Still Ahead")).toBe(0);
    // Turnout is of the events held: 2 of Over Already's 3, not 2 of all 4.
    expect(t.stats?.find((s) => s.label === "Attended")?.hint).toBe("67% turnout at events held");
  });

  it("events: an event still to come leaves turnout unstated", async () => {
    const [ahead] = await db.insert(schema.events).values({ title: "Not Yet", slug: "not-yet", startsAt: new Date("2026-07-29T10:00:00Z"), published: true }).returning();
    await db.insert(schema.eventTickets).values([{ eventId: ahead!.id }, { eventId: ahead!.id }]);

    const t = await run("events");
    expect(t.stats?.find((s) => s.label === "Attended")?.hint).toBe("No events held yet");
  });

  it("events report is closed to a role without Events access", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000e3", role: "journal_admin" as const };
    await expect(reports.runReport(journalAdmin, "events")).rejects.toThrow();
  });

  it("email campaigns: no opens, and clicks read the lifecycle right", async () => {
    // email_recipients.status is a LIFECYCLE, not a set of counters, so a
    // recipient who clicked has status 'clicked' and nothing else.
    const [c] = await db
      .insert(schema.emailCampaigns)
      .values({ subject: "July bulletin", status: "sent", sentAt: new Date("2026-07-05T09:00:00Z") })
      .returning();
    const to = async (email: string, status: "sent" | "delivered" | "clicked" | "bounced" | "suppressed") =>
      db.insert(schema.emailRecipients).values({ campaignId: c!.id, email, status });
    await to("a@example.com", "clicked");
    await to("b@example.com", "delivered");
    await to("c@example.com", "delivered");
    await to("d@example.com", "bounced");
    await to("e@example.com", "suppressed");

    const t = await run("email-campaigns");
    expect(t.rows).toHaveLength(1);
    const [, , recipients, clicked, bounced] = t.rows[0]!.cells;
    expect(recipients).toBe(5);
    expect(clicked).toBe(1);
    expect(bounced).toBe(1);
    // No Opened column at all, not a zero: absent.
    expect(t.columns.map((c) => c.label)).not.toContain("Opened");
    expect(t.stats?.map((s) => s.label)).not.toContain("Opened");
    expect(t.notes).toContain("Opens are not counted.");
  });

  it("email campaigns are closed to a role without Emails access", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000e4", role: "journal_admin" as const };
    await expect(reports.runReport(journalAdmin, "email-campaigns")).rejects.toThrow();
  });

  describe("conference tickets", () => {
    /**
     * Two conferences a year apart, a workshop, and a conference called off,
     * booked by people whose membership changed in between: the year-on-year
     * comparison is exactly where "a member today" and "a member when they
     * booked" part company.
     */
    async function arrange() {
      const conference = async (slug: string, startsAt: string, extra: { category?: string; cancelledAt?: Date } = {}) => {
        const [ev] = await db
          .insert(schema.events)
          .values({ title: `Conference ${slug}`, slug, category: extra.category ?? "conference", startsAt: new Date(startsAt), published: true, cancelledAt: extra.cancelledAt ?? null })
          .returning();
        await db.insert(schema.eventTicketTypes).values([
          { eventId: ev!.id, label: "Member", pricePennies: 6500, audience: "members" as const, position: 0 },
          { eventId: ev!.id, label: "Standard", pricePennies: 9500, position: 1 },
          { eventId: ev!.id, label: "Student / unwaged", pricePennies: 4500, concession: true, position: 2 },
        ]);
        return ev!;
      };
      const person = async (first: string, periods: { from: string; to?: string }[] = []) => {
        const [m] = await db.insert(schema.members).values({ email: `${first.toLowerCase()}@example.org`, firstName: first, lastName: "Tester" }).returning();
        for (const p of periods) {
          await db.insert(schema.membershipPeriods).values({ memberId: m!.id, startedAt: new Date(p.from), endedAt: p.to ? new Date(p.to) : null, source: "harbour" });
        }
        return m!;
      };
      const place = async (eventId: string, memberId: string, ticketType: string, at: string, o: { cancelled?: boolean; refunded?: boolean } = {}) => {
        let contributionId: string | null = null;
        if (o.refunded) {
          const [c] = await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 9500, status: "refunded", refundAmountPennies: 9500 }).returning();
          contributionId = c!.id;
        }
        await db.insert(schema.eventTickets).values({ eventId, memberId, ticketType, contributionId, createdAt: new Date(at), cancelledAt: o.cancelled ? new Date(at) : null });
      };

      const c2024 = await conference("c2024", "2024-06-15T09:30:00Z", { cancelledAt: new Date("2024-05-01T00:00:00Z") });
      const c2025 = await conference("c2025", "2025-06-14T09:30:00Z");
      const c2026 = await conference("c2026", "2026-06-13T09:30:00Z");
      const workshop = await conference("w2026", "2026-03-01T10:00:00Z", { category: "workshop" });

      const alice = await person("Aurelia", [{ from: "2019-01-01T00:00:00Z" }]);
      // A member in 2025, lapsed since: still one of 2025's members.
      const bob = await person("Barnaby", [{ from: "2019-01-01T00:00:00Z", to: "2025-12-31T00:00:00Z" }]);
      const carol = await person("Cressida");
      // Joined in March 2026: a non-member in 2025, a member in 2026.
      const dan = await person("Desmond", [{ from: "2026-03-01T00:00:00Z" }]);
      const eve = await person("Ottoline");
      const frank = await person("Fitzroy", [{ from: "2019-01-01T00:00:00Z" }]);
      const gina = await person("Guinevere");

      await place(c2024.id, alice.id, "Member", "2024-03-01T12:00:00Z", { cancelled: true });

      const booked2025 = "2025-05-01T12:00:00Z";
      await place(c2025.id, alice.id, "Member", booked2025);
      await place(c2025.id, alice.id, "Member", booked2025, { cancelled: true });
      await place(c2025.id, bob.id, "Member", booked2025);
      await place(c2025.id, carol.id, "Standard", booked2025);
      await place(c2025.id, dan.id, "Standard", booked2025);
      await place(c2025.id, eve.id, "Student / unwaged", booked2025);
      await place(c2025.id, frank.id, "Student / unwaged", booked2025);
      await place(c2025.id, gina.id, "Standard", booked2025, { refunded: true });

      const booked2026 = "2026-05-01T12:00:00Z";
      // Alice and her guest: both seats carry her member_id, as a booking does.
      await place(c2026.id, alice.id, "Member", booked2026);
      await place(c2026.id, alice.id, "Member", booked2026);
      await place(c2026.id, dan.id, "Member", booked2026);
      await place(c2026.id, carol.id, "Student / unwaged", booked2026);

      await place(workshop.id, carol.id, "Standard", "2026-02-01T12:00:00Z");
      return { c2024, c2025, c2026, names: ["Aurelia", "Barnaby", "Cressida", "Desmond", "Ottoline", "Fitzroy", "Guinevere", "Tester", "example.org"] };
    }

    it("counts each conference's places, newest first: members when they booked, concessions within them", async () => {
      const { c2024, c2025, c2026 } = await arrange();
      const t = await reports.runReport(superadmin, "conference-tickets");
      expect(t.columns.map((c) => c.label)).toEqual(["Conference", "Date", "Tickets", "Members", "Non-members", "Concessions"]);
      // The workshop is not a conference; the called-off 2024 conference is a row of zeros.
      expect(t.rows.map((r) => r.drill)).toEqual([c2026, c2025, c2024].map((c) => ({ to: "event", params: { id: c.id } })));
      const figures = t.rows.map((r) => r.cells.slice(2));
      expect(figures).toEqual([
        [4, 3, 1, 1],
        // Alice, Bob (lapsed since) and Frank (on a concession) were members;
        // Carol, Dan (joined 2026), Eve and Gina (refunded, not cancelled) were
        // not. (The variables; the names they carry are rarer, so the next
        // test's "no name anywhere" cannot match a word like "Events".)
        [7, 3, 4, 2],
        [0, 0, 0, 0],
      ]);
      for (const [tickets, members, nonMembers] of figures) expect(Number(members) + Number(nonMembers)).toBe(tickets);
      expect(t.stats?.map((s) => [s.label, s.value])).toEqual([
        ["2026", 4],
        ["2025", 7],
        ["2024", 0],
      ]);
      expect(t.period).toBeUndefined();
      // No notes: the column headings carry it, and the counting rules are in
      // docs/reports.md.
      expect(t.notes).toBeUndefined();
    });

    it("🛑 counts only: no cell and no note names a person", async () => {
      const { names } = await arrange();
      const t = await reports.runReport(superadmin, "conference-tickets");
      const text = JSON.stringify({ cells: t.rows.map((r) => r.cells), stats: t.stats, notes: t.notes });
      for (const name of names) expect(text, name).not.toContain(name);
      expect(t.rows.every((r) => r.drill?.to === "event")).toBe(true);
    });

    it("opens for the roles holding reports.conferences, and no other", async () => {
      await arrange();
      const allowed = ["superadmin", "events_admin", "conference_organiser"] as const;
      const refused = ["registration_admin", "emails_admin", "journal_admin", "website_editor"] as const;
      for (const role of allowed) {
        const actor = { id: "00000000-0000-0000-0000-0000000000f1", role };
        expect((await reports.runReport(actor, "conference-tickets")).rows, role).toHaveLength(3);
        expect((await reports.visibleReports(actor)).map((r) => r.key), role).toContain("conference-tickets");
      }
      for (const role of refused) {
        const actor = { id: "00000000-0000-0000-0000-0000000000f2", role };
        await expect(reports.runReport(actor, "conference-tickets"), role).rejects.toThrow();
        expect((await reports.visibleReports(actor)).map((r) => r.key), role).not.toContain("conference-tickets");
      }
    });
  });

  it("bespoke-page reports are filtered by role like the rest", async () => {
    // Journal readership and the donations ledger render their own pages, so this
    // list is the only thing standing between a role and a report it shouldn't open.
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000e5", role: "journal_admin" as const };
    const keys = (a: typeof superadmin | typeof journalAdmin) => reports.visibleExternalReports(a).map((r) => r.key);
    expect(keys(superadmin)).toEqual(expect.arrayContaining(["journal-readership", "donations"]));
    expect(keys(journalAdmin)).toContain("journal-readership");
    expect(keys(journalAdmin)).not.toContain("donations");
  });

  it("CPD reports the cycle in progress, and says the shortfall out loud", async () => {
    // The June round's year runs 1 Jun – 31 May and submissions carry the ENDING
    // year. On 27 July 2026 we are in the year ending May 2027 — comparing a
    // half-finished year against a full-year minimum would otherwise read as
    // everyone failing.
    const [m] = await db.insert(schema.members).values({ email: "cpd@example.com", firstName: "Cee", lastName: "Pee" }).returning();
    const [sub] = await db
      .insert(schema.accreditationSubmissions)
      .values({ feeAmountPennies: 5500, memberId: m!.id, year: 2027, status: "draft" })
      .returning();
    await db.insert(schema.cpdEntries).values([
      { submissionId: sub!.id, activityType: 1, hours: 6 },
      { submissionId: sub!.id, activityType: 7, hours: 4 },
    ]);

    const t = await reports.runReport(superadmin, "cpd", { now: new Date("2026-07-27T00:00:00Z") });
    expect(t.rows).toHaveLength(1);
    // Submission, with the shortfall, beside the hours: in view at phone width.
    expect(t.columns.map((c) => c.label)).toEqual(["Member", "Hours", "Submission", "Entries", "UKCP round"]);
    expect(t.rows[0]!.cells[1]).toBe(10);
    // 25h minimum, 10 logged → 15 short, said on the row rather than left to arithmetic.
    // The staff word for the status, not the stored one.
    expect(t.rows[0]!.cells[2]).toBe("Draft, 15h short");
    expect(t.rows[0]!.cells[3]).toBe(2);
    expect(t.rows[0]!.cells[4]).toBe("June");
    expect(t.stats?.find((s) => s.label === "Below the minimum")?.value).toBe(1);
    expect(t.notes?.some((n) => n.startsWith("Years in progress: "))).toBe(true);
  });

  it("CPD picks the right cycle either side of 1 June", async () => {
    const [m] = await db.insert(schema.members).values({ email: "cycle@example.com", firstName: "Cy", lastName: "Cle" }).returning();
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: m!.id, year: 2026, status: "draft" });

    // 1 May 2026 is still inside the cycle ENDING May 2026.
    const may = await reports.runReport(superadmin, "cpd", { now: new Date("2026-05-01T00:00:00Z") });
    expect(may.rows).toHaveLength(1);

    // 1 July 2026 is in the NEXT cycle, so that submission is out of scope.
    const july = await reports.runReport(superadmin, "cpd", { now: new Date("2026-07-01T00:00:00Z") });
    expect(july.rows).toHaveLength(0);
  });

  it("CPD follows each submission's round: the October round's year runs to 30 September", async () => {
    const person = async (email: string, last: string) => (await db.insert(schema.members).values({ email, firstName: "Cee", lastName: last }).returning())[0]!.id;
    const june = await person("june-cpd@example.com", "June");
    const october = await person("october-cpd@example.com", "October");
    const [juneSub] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: june, year: 2027, status: "draft" }).returning();
    const [octSub] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: october, year: 2026, round: "october", status: "draft" }).returning();
    // The October round's next year, not yet in progress on 27 July.
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: october, year: 2027, round: "october", status: "draft" });
    await db.insert(schema.cpdEntries).values([
      { submissionId: juneSub!.id, activityType: 1, hours: 4.5 },
      { submissionId: octSub!.id, activityType: 2, hours: 20 },
    ]);
    const nameRoundHours = (rows: { cells: unknown[] }[]) => rows.map((r) => [r.cells[0], r.cells[4], r.cells[1]]);

    // 27 July 2026: June round in its 2027 year, October round still in its 2026 year.
    const t = await reports.runReport(superadmin, "cpd", { now: new Date("2026-07-27T00:00:00Z") });
    // Most hours first.
    expect(nameRoundHours(t.rows)).toEqual([
      ["Cee October", "October", 20],
      ["Cee June", "June", 4.5],
    ]);
    expect(t.stats?.find((s) => s.label === "Members logging CPD")?.hint).toBe("1 in the October round");
    // The card shows the hours the table's total does, half hours and all, and
    // names each round's year rather than "this year".
    const logged = t.stats?.find((s) => s.label === "Hours logged");
    expect([logged?.value, t.totals?.[1]]).toEqual([24.5, 24.5]);
    // Each date held on one line by no-break spaces.
    const nb = (text: string) => text.replace(/(\d+) (\w+) (\d{4})/g, "$1\u00a0$2\u00a0$3");
    expect(logged?.hint).toBe(nb("Years to 31 May 2027 and 30 Sept 2026"));
    expect(t.notes?.[0]).toBe(nb("Years in progress: 1 Jun 2026 – 31 May 2027 (June round), 1 Oct 2025 – 30 Sept 2026 (October round)."));
    expect(t.notes?.[2]).toBe(nb("Only members with a submission for 1 Jun 2026 – 31 May 2027 or 1 Oct 2025 – 30 Sept 2026 appear. Someone who hasn't started one isn't logging CPD here at all."));

    // 12 October 2026: the October round has moved on to its 2027 year, which has no hours yet.
    const later = await reports.runReport(superadmin, "cpd", { now: new Date("2026-10-12T12:00:00Z") });
    expect(nameRoundHours(later.rows)).toEqual([
      ["Cee June", "June", 4.5],
      ["Cee October", "October", 0],
    ]);
  });

  it("the UKCP register lists every registrant, no date first, with their five-year years", async () => {
    const person = async (email: string, name: string, v: Record<string, unknown>) => {
      const [m] = await db.insert(schema.members).values({ email, firstName: name.split(" ")[0]!, lastName: name.split(" ")[1]!, fullName: name, ...v } as never).returning();
      return m!.id;
    };
    const june = await person("june@example.org", "Ada June", { ukcpRegistered: true, ukcpNumber: "UKCP-1001", ukcpFirstRegistered: "2008-06-01" });
    const october = await person("oct@example.org", "Bea October", { ukcpRegistered: true, ukcpFirstRegistered: "2015-10-03", ukcpRound: "october" });
    const unset = await person("unset@example.org", "Zoe Unset", { ukcpRegistered: true });
    // Not registrants: a date without the flag, and an erased registrant.
    await person("flagless@example.org", "Cal Flagless", { ukcpFirstRegistered: "2010-06-01" });
    await person("gone@example.org", "Del Gone", { ukcpRegistered: true, deletedAt: new Date() });
    await db.insert(schema.accreditationSubmissions).values([
      { feeAmountPennies: 5500, memberId: june, year: 2025, status: "approved" },
      { feeAmountPennies: 5500, memberId: june, year: 2026, status: "submitted" },
    ]);

    // February 2027: both rounds are in their 2027 year.
    const t = await reports.runReport(superadmin, "ukcp-register", { now: new Date("2027-02-15T12:00:00Z") });
    expect(t.rows.map((r) => r.cells[0])).toEqual(["Zoe Unset", "Ada June", "Bea October"]);
    expect(t.rows.map((r) => r.drill)).toEqual([unset, june, october].map((id) => ({ to: "member", params: { id } })));
    expect(t.rows[0]!.cells).toEqual(["Zoe Unset", "—", "June", "Not set", "—", "—", "—", "—"]);
    // June 2008: year 1 is 2009, so the 2017 rule: 2017, 2022, 2027.
    expect(t.rows[1]!.cells).toEqual(["Ada June", "UKCP-1001", "June", "1 Jun 2008", "2022", "2027", "2026", "Submitted"]);
    // October 2015: year 1 is 2016, so 2020, 2025, 2030.
    expect(t.rows[2]!.cells).toEqual(["Bea October", "—", "October", "3 Oct 2015", "2025", "2030", "—", "—"]);
    // Both rounds' 2026 deadlines have passed, so each is due 2027: Ada's is a five-year.
    expect(t.stats?.map((s) => [s.label, s.value, s.hint])).toEqual([
      ["Registrants", 3, "1 in the October round"],
      ["First registered not set", 1, undefined],
      ["Five-year due 30 Jun 2027", 1, "June round"],
      ["Five-year due 31 Oct 2027", 0, "October round"],
    ]);
    expect(t.columns.map((c) => c.label)).toEqual(["Member", "UKCP number", "UKCP round", "First registered", "Last five-year", "Next five-year", "Latest renewal", "Status"]);
    expect(t.asAt).toBe("2027-02-15");

    // 12 Oct 2026: an October registrant whose five-year year is 2026 is due by
    // 31 Oct 2026, though the October round's 2027 year has started; the June
    // round has moved on to 2027.
    const due = await person("due@example.org", "Eve Due", { ukcpRegistered: true, ukcpFirstRegistered: "2021-10-01", ukcpRound: "october" });
    const oct = await reports.runReport(superadmin, "ukcp-register", { now: new Date("2026-10-12T12:00:00Z") });
    // By surname after the ones with no date: Due before June, though Eve is after Ada and Bea.
    expect(oct.rows.map((r) => r.cells[0])).toEqual(["Zoe Unset", "Eve Due", "Ada June", "Bea October"]);
    expect(oct.rows.find((r) => r.drill?.params.id === due)!.cells.slice(4, 6)).toEqual(["—", "2026"]);
    expect(oct.stats?.slice(2).map((s) => [s.label, s.value])).toEqual([
      ["Five-year due 31 Oct 2026", 1],
      ["Five-year due 30 Jun 2027", 1],
    ]);
    // The day after the deadline it is behind her.
    const nov = await reports.runReport(superadmin, "ukcp-register", { now: new Date("2026-11-01T12:00:00Z") });
    expect(nov.rows.find((r) => r.drill?.params.id === due)!.cells.slice(4, 6)).toEqual(["2026", "2031"]);
    expect(nov.stats?.slice(2).map((s) => [s.label, s.value])).toEqual([
      ["Five-year due 30 Jun 2027", 1],
      ["Five-year due 31 Oct 2027", 0],
    ]);

    // The UKCP file's: the Membership secretary, who holds the rest of a person, does not open it.
    const as = (role: string): Actor => ({ id: "00000000-0000-0000-0000-0000000000e9", role }) as Actor;
    await expect(reports.runReport(as("registration_officer"), "ukcp-register")).resolves.toMatchObject({ key: "ukcp-register" });
    await expect(reports.runReport(as("registration_admin"), "ukcp-register")).rejects.toThrow(/access/i);
  });

  it("counts members by country, active memberships only", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9000 }).returning();
    const person = async (country: string | null, status: "active" | "lapsed") => {
      const [m] = await db.insert(schema.members).values({ email: `${country}-${status}-${Math.random()}@example.com`, firstName: "A", lastName: "B", country }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status });
    };
    await person("United Kingdom", "active");
    await person("United Kingdom", "active");
    await person("Ireland", "active");
    await person("Ireland", "lapsed"); // must not count
    await person(null, "active");

    const t = await reports.runReport(superadmin, "members-by-country");
    // Country rows only — the second column is blank on those; a nation row
    // under the UK carries the nation there (tested in placed-country.integration).
    const byCountry = Object.fromEntries(t.rows.filter((r) => r.cells[1] === "").map((r) => [r.cells[0], r.cells[2]]));
    expect(byCountry["United Kingdom"]).toBe(2);
    expect(byCountry["Ireland"]).toBe(1);
    expect(byCountry["(not given)"]).toBe(1);
    expect(t.totals?.[2]).toBe(4);
  });

  it("breaks members by country down by region: England's under England, a US state under the US", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9000 }).returning();
    const person = async (placedCountry: string, placedNation: string | null, placedRegion: string | null) => {
      const [m] = await db.insert(schema.members).values({ email: `r-${Math.random()}@example.com`, firstName: "A", lastName: "B", placedCountry, placedNation, placedRegion }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    };
    await person("United Kingdom", "England", "London");
    await person("United Kingdom", "England", "London");
    await person("United Kingdom", "England", "South West");
    await person("United Kingdom", "Wales", null);
    await person("United States", null, "Texas");

    const t = await reports.runReport(superadmin, "members-by-country");
    expect(t.rows.map((r) => [r.cells[0], r.cells[1], r.cells[2], r.subrow === true, r.drill != null])).toEqual([
      ["United Kingdom", "", 4, false, true],
      ["United Kingdom", "England", 3, true, true],
      ["United Kingdom", "England · London", 2, true, false],
      ["United Kingdom", "England · South West", 1, true, false],
      ["United Kingdom", "Wales", 1, true, true],
      ["United States", "", 1, false, true],
      ["United States", "Texas", 1, true, false],
    ]);
    expect(t.totals?.[2]).toBe(5);
  });

  it("sums donations and Gift Aid by place: the member record, else the declaration's postcode, else Unknown", async () => {
    const londoner = (await db.insert(schema.members).values({ email: `d-${Math.random()}@example.com`, firstName: "A", lastName: "B", placedCountry: "United Kingdom", placedNation: "England", placedRegion: "London" }).returning())[0]!;
    const texan = (await db.insert(schema.members).values({ email: `d-${Math.random()}@example.com`, firstName: "C", lastName: "D", placedCountry: "United States", placedRegion: "Texas" }).returning())[0]!;
    const give = async (o: { amount: number; memberId?: string; at?: string; refund?: number; declare?: { postcode: string | null; memberId?: string } }) => {
      const [c] = await db
        .insert(schema.contributions)
        .values({ type: "donation", amountPennies: o.amount, memberId: o.memberId ?? null, status: o.refund ? "refunded" : "succeeded", refundAmountPennies: o.refund ?? null, createdAt: new Date(o.at ?? "2026-07-10T12:00:00Z") })
        .returning();
      if (o.declare) await db.insert(schema.giftAidDeclarations).values({ contributionId: c!.id, memberId: o.declare.memberId ?? null, declarantName: "X", declarantAddress: "1 Street", declarantPostcode: o.declare.postcode });
    };
    // A postcode answer Harbour already holds, for the guest declarant.
    await db.insert(schema.geocodeCache).values({ provider: "postcodes.io", query: "ox1 2jd", lat: 51.75, lng: -1.26, country: "United Kingdom", nation: "England", region: "South East" });

    await give({ amount: 10000, memberId: londoner.id, declare: { postcode: "EC1A 1BB", memberId: londoner.id } });
    await give({ amount: 4000, memberId: londoner.id, refund: 1000 });
    await give({ amount: 2500, memberId: texan.id });
    await give({ amount: 2000, declare: { postcode: "OX1  2JD" } }); // a guest, placed through the cache
    await give({ amount: 1000, declare: { postcode: "EH99 1SP" } }); // a guest whose postcode Harbour has no answer for: Scotland by its letters
    await give({ amount: 500 }); // nobody: Unknown
    await give({ amount: 9900, memberId: texan.id, at: "2026-05-10T12:00:00Z" }); // outside the period

    const t = await run("donations-by-place");
    expect(t.rows.map((r) => r.cells)).toEqual([
      ["United Kingdom", "", 4, 16000, 13000, 3250],
      ["United Kingdom", "England", 3, 15000, 12000, 3000],
      ["United Kingdom", "England · London", 2, 13000, 10000, 2500],
      ["United Kingdom", "England · South East", 1, 2000, 2000, 500],
      ["United Kingdom", "Scotland", 1, 1000, 1000, 250],
      ["United States", "", 1, 2500, 0, 0],
      ["United States", "Texas", 1, 2500, 0, 0],
      ["Unknown", "", 1, 500, 0, 0],
    ]);
    expect(t.totals).toEqual(["Total", "", 6, 19000, 13000, 3250]);
    expect(t.columns.map((c) => c.label)).not.toContain("Name");
  });

  it("by country counts a paid-through member, and not one whose cancellation is over", async () => {
    // Paid-through: `cancelled` is the state of the mandate, not the
    // membership — someone paid through to a future date is a member and
    // belongs in their country's count. The drill lands on People's Active
    // filter, which says the same, so row and list agree.
    const now = new Date("2026-07-26T00:00:00Z");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9000 }).returning();
    const person = async (country: string, status: "active" | "cancelled", cancelAt: string | null) => {
      const [m] = await db.insert(schema.members).values({ email: `${country}-${cancelAt}-${Math.random()}@example.com`, firstName: "A", lastName: "B", country }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status, cancelAt: cancelAt ? new Date(cancelAt) : null });
    };
    await person("United Kingdom", "active", null);
    await person("United Kingdom", "cancelled", "2027-01-01T00:00:00Z"); // paid through — counts
    await person("Ireland", "cancelled", "2026-01-01T00:00:00Z"); // over — must not count

    const t = await reports.runReport(superadmin, "members-by-country", { now });
    const byCountry = Object.fromEntries(t.rows.filter((r) => r.cells[1] === "").map((r) => [r.cells[0], r.cells[2]]));
    expect(byCountry["United Kingdom"]).toBe(2);
    expect(byCountry["Ireland"]).toBeUndefined();
    expect(t.totals?.[2]).toBe(2);
  });

  // A totals row that does not total its column is read as the answer.
  it("every numeric totals cell equals the sum of its own column", async () => {
    await pay({ type: "donation", amount: 10000 });
    await pay({ type: "donation", amount: 4000, status: "refunded", refund: 1500 });
    await pay({ type: "event_ticket", amount: 2500 });

    let cellsChecked = 0;
    for (const key of ["sales", "donations-by-place", "members-by-country", "membership-breakdown", "events", "email-campaigns", "cpd"] as const) {
      const t = await run(key);
      if (!t.totals || t.rows.length === 0) continue;
      t.totals.forEach((cell, i) => {
        cellsChecked += typeof cell === "number" ? 1 : 0;
        // A non-numeric total (the Share column's "100%") is a label, not a sum.
        if (typeof cell !== "number") return;
        // A subrow is a breakdown of the row above it (the UK's nations), so
        // its figure is already in the column once.
        const sum = t.rows.filter((r) => !r.subrow).reduce((a, r) => a + (typeof r.cells[i] === "number" ? (r.cells[i] as number) : 0), 0);
        // CPD hours are rounded to 1dp per row and again in the total.
        expect(Math.abs(cell - sum), `${key}: total under "${t.columns[i]?.label}" is ${cell}, column sums to ${sum}`).toBeLessThanOrEqual(0.11);
      });
    }
    // Guard the guard: every report with no rows is skipped, so without this the
    // sweep passes loudest when it is checking nothing at all.
    expect(cellsChecked, "the sweep actually examined some totals").toBeGreaterThanOrEqual(4);
  });

  it("breaks membership down by tier and status", async () => {
    const [uk] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9000 }).returning();
    const [student] = await db.insert(schema.membershipTiers).values({ slug: "student", name: "Student", pricePennies: 4500 }).returning();
    const add = async (tierId: string, status: "active" | "lapsed") => {
      const [m] = await db.insert(schema.members).values({ email: `${tierId}-${status}-${Math.random()}@example.com`, firstName: "A", lastName: "B" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status });
    };
    await add(uk!.id, "active");
    await add(uk!.id, "lapsed");
    await add(student!.id, "active");

    const t = await reports.runReport(superadmin, "membership-breakdown");
    expect(t.totals?.[2]).toBe(3);
    // The caveat matters: this total is memberships, not "members" in the strict
    // sense, and someone will quote it at Exco.
    expect(t.notes?.[0]).toMatch(/lapsed and cancelled/i);
  });

  it("breakdown puts a paid-through member under Active, not Former", async () => {
    // The SQL groups by status, which cannot see `cancel_at` — so before the
    // grouped `live` boolean, a member who had merely switched auto-renewal off
    // sat in the Former members row and stat with months still paid for.
    const now = new Date("2026-07-26T00:00:00Z");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 9000 }).returning();
    const add = async (status: "active" | "cancelled", cancelAt: string | null) => {
      const [m] = await db.insert(schema.members).values({ email: `${status}-${cancelAt}-${Math.random()}@example.com`, firstName: "A", lastName: "B" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status, cancelAt: cancelAt ? new Date(cancelAt) : null });
    };
    await add("active", null);
    await add("cancelled", "2027-01-01T00:00:00Z"); // paid through — a member
    await add("cancelled", "2026-01-01T00:00:00Z"); // over — a former member

    const t = await reports.runReport(superadmin, "membership-breakdown", { now });
    const row = (status: string) => t.rows.find((r) => r.cells[0] === "UK member" && r.cells[1] === status);
    expect(row("Active")?.cells[2]).toBe(2);
    expect(row("Former member")?.cells[2]).toBe(1);

    const stat = (label: string) => t.stats?.find((s) => s.label === label)?.value;
    expect(stat("Active members")).toBe(2);
    expect(stat("Former members")).toBe(1);
  });

  // ── Broken links on Find a therapist ───────────────────────────────────────
  //
  // The membership secretary's list: listed members whose
  // own website address fails the monthly check, and whether they have been
  // told. The rows are `member_website_checks` as the monthly job leaves them
  // — nothing is fetched — read back under the Broken links report's rules.
  describe("Broken links on Find a therapist", () => {
    const CHECKED = new Date("2026-09-02T06:00:00Z");
    const TOLD = new Date("2026-08-02T06:00:00Z");
    const NOW = new Date("2026-09-06T12:00:00Z");
    let tierId: string;

    beforeEach(async () => {
      const [tier] = await db
        .insert(schema.membershipTiers)
        .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, currency: "gbp", billingInterval: "year" })
        .returning({ id: schema.membershipTiers.id });
      tierId = tier!.id;
    });

    /** A member the check would actually have looked at: opted in, on a
     *  listing tier, with a live membership — `listedInDirectory`, which is
     *  what both the job and this report filter on. */
    async function listed(last: string, website: string | null, opts: { optIn?: boolean } = {}): Promise<string> {
      const [m] = await db
        .insert(schema.members)
        .values({ email: `${last.toLowerCase()}@example.org`, firstName: "Test", lastName: last, website, directoryOptIn: opts.optIn ?? true })
        .returning({ id: schema.members.id });
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "auto", currentPeriodEnd: new Date("2027-09-01T00:00:00Z") });
      return m!.id;
    }

    const check = (memberId: string, url: string, row: { outcome?: string; statusCode?: number | null; failures?: number; notifiedAt?: Date | null } = {}) =>
      db.insert(schema.memberWebsiteChecks).values({
        memberId,
        url,
        lastCheckedAt: CHECKED,
        outcome: row.outcome ?? "broken",
        statusCode: row.statusCode ?? null,
        consecutiveFailures: row.failures ?? 1,
        notifiedAt: row.notifiedAt ?? null,
      });

    const run = () => reports.runReport(superadmin, "directory-broken-links", { now: NOW });
    const stat = (t: Awaited<ReturnType<typeof run>>, label: string) => t.stats?.find((s) => s.label === label)?.value;

    it("lists a failing address with the member, the outcome, when it was checked and when they were told — and the row opens the person", async () => {
      const id = await listed("Lovelace", "https://ada.example.org/");
      await check(id, "https://ada.example.org/", { statusCode: 404, failures: 3, notifiedAt: TOLD });

      const t = await run();
      expect(t.rows).toHaveLength(1);
      // The Website report's word with the status beside it, dates as the
      // office reads them, the failure count that explains the email, and the
      // email's date.
      expect(t.rows[0]!.cells).toEqual(["Test Lovelace", "https://ada.example.org/", "Not found · 404", "2 Sept 2026", 3, "2 Aug 2026"]);
      expect(t.rows[0]!.drill).toEqual({ to: "member", params: { id } });

      expect(stat(t, "Failing addresses")).toBe(1);
      expect(stat(t, "Members")).toBe(1);
      expect(stat(t, "Emailed")).toBe(1);
      // What the member was told is named, as the admin sees it.
      expect(t.notes?.[0]).toContain("Website address not answering");
    });

    it("🛑 a refusal is a working site and is not a row, and the note says so", async () => {
      // A firewall answering 403 — or a 405 to our HEAD and GET — is a server
      // that answered and declined US. The monthly check never chases the
      // member about it, and this list must not either: it is a list of
      // people to write to.
      await check(await listed("Guarded", "https://guarded.example.org/"), "https://guarded.example.org/", { outcome: "blocked", statusCode: 403, failures: 0 });
      await check(await listed("Quirky", "https://quirky.example.org/"), "https://quirky.example.org/", { outcome: "blocked", statusCode: 405, failures: 0 });

      const t = await run();
      expect(t.rows).toHaveLength(0);
      expect(stat(t, "Failing addresses")).toBe(0);
      expect(t.notes?.some((n) => n.startsWith("2 addresses answered and refused"))).toBe(true);
    });

    it("🛑 belongs to the people section — a website editor is refused, a people-reader is not", async () => {
      // docs/roles.md: website_editor reaches "no member records at any
      // level", and every row here is one. The Broken links report is where
      // that role sees the same addresses without the people.
      await expect(reports.runReport({ id: superadmin.id, role: "website_editor" }, "directory-broken-links")).rejects.toThrow(/access/i);
      // The Membership secretary holds people:read, which is what the section
      // rule asks. The Events admin does not (it has no People list), and the
      // agreed matrix takes the reports that name members from it with the list.
      await expect(reports.runReport({ id: superadmin.id, role: "registration_admin" }, "directory-broken-links")).resolves.toMatchObject({ key: "directory-broken-links" });
      await expect(reports.runReport(eventsAdmin, "directory-broken-links")).rejects.toThrow(/access/i);
    });
  });
});

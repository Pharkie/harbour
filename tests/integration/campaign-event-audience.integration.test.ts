import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// "Booked <event>" as a campaign audience, so last year's attendees can be told
// first. The people who held a live place on a PAST event, through the same
// consent gate as every other audience: cancelled and refunded places out,
// opted-out and suppressed and erased and archived people out, a guest in only
// once they have opted in. And only for a role holding Emails.
//
// 20s for the file: a send walks the whole audience path, and a serial gate on
// a busy box is what takes the time.
describe.skipIf(!hasDb)("campaign audience: people who booked a past event (integration)", { timeout: 20_000 }, () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let erase: typeof import("../../src/services/member-erase.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };
  const DAY = 86_400_000;
  const text = [{ type: "text" as const, text: "Conference 2026 is open, and you hear first." }];

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    erase = await import("../../src/services/member-erase.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const person = async (email: string, v: { optIn?: boolean; filing?: "member" | "contact" | "archived" } = {}) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: email.split("@")[0]!, lastName: "Test", marketingOptIn: v.optIn ?? true, filingState: v.filing ?? "member" })
      .returning({ id: schema.members.id });
    return m!.id;
  };
  const event = async (title: string, startsAt: Date, v: { category?: string; cancelled?: boolean } = {}) => {
    const [e] = await db
      .insert(schema.events)
      .values({ slug: title.toLowerCase().replace(/\s+/g, "-"), title, startsAt, category: v.category ?? null, cancelledAt: v.cancelled ? new Date() : null })
      .returning({ id: schema.events.id });
    return e!.id;
  };
  const ticket = (eventId: string, memberId: string | null, v: { cancelled?: boolean; contributionId?: string; attendeeEmail?: string } = {}) =>
    db.insert(schema.eventTickets).values({ eventId, memberId, cancelledAt: v.cancelled ? new Date() : null, contributionId: v.contributionId ?? null, attendeeEmail: v.attendeeEmail ?? null });

  /** Conference 2025, a year ago, with one booker of every kind the audience has
   *  to tell apart. Returns the event and the two people it must reach. */
  const arrange = async () => {
    await db.insert(schema.members).values({ id: admin.id, email: "office@example.com", firstName: "Of", lastName: "Fice", marketingOptIn: false });
    const conf = await event("Conference 2025", new Date(Date.now() - 365 * DAY), { category: "conference" });

    const came = await person("came@example.com");
    await ticket(conf, came);
    await ticket(conf, came); // a second place in the same booking: still one email
    const guest = await person("guest-opted-in@example.com", { filing: "contact" }); // booked without an account, opted in since
    await ticket(conf, guest);

    await ticket(conf, await person("cancelled@example.com"), { cancelled: true });
    const eventsOff = await person("events-off@example.com");
    await db.insert(schema.memberEmailPrefs).values({ memberId: eventsOff, category: "event-reminders" });
    await ticket(conf, eventsOff);
    await ticket(conf, await person("no-consent@example.com", { optIn: false }));
    await ticket(conf, await person("guest-no-consent@example.com", { optIn: false, filing: "contact" }));
    await ticket(conf, await person("archived@example.com", { filing: "archived" }));
    const bounced = await person("bounced@example.com");
    await db.insert(schema.emailSuppressions).values({ email: "bounced@example.com", reason: "bounce" });
    await ticket(conf, bounced);
    const refunded = await person("refunded@example.com");
    const [c] = await db.insert(schema.contributions).values({ memberId: refunded, type: "event_ticket", amountPennies: 12000, status: "refunded" }).returning({ id: schema.contributions.id });
    await ticket(conf, refunded, { contributionId: c!.id });
    const erased = await person("erased@example.com");
    await ticket(conf, erased);
    const r = await erase.eraseMember(admin, erased, "erased Test");
    expect(r.ok).toBe(true);
    await ticket(conf, null, { attendeeEmail: "no-record@example.com" }); // a place with no person behind it

    // Someone who booked a DIFFERENT past event only.
    const seminar = await event("Evening seminar", new Date(Date.now() - 30 * DAY));
    await ticket(seminar, await person("seminar-only@example.com"));
    return { conf, seminar, came, guest };
  };

  it("offers past events with bookings, newest first, counted under the category", async () => {
    const { conf, seminar } = await arrange();
    await ticket(await event("Conference 2026", new Date(Date.now() + 60 * DAY), { category: "conference" }), await person("early@example.com"));
    await ticket(await event("Called off", new Date(Date.now() - 10 * DAY), { cancelled: true }), await person("called-off@example.com"));
    await event("Nobody came", new Date(Date.now() - 5 * DAY));

    const events = (await campaigns.listAudiences(admin, "event-reminders")).filter((a) => a.kind === "event");
    expect(events.map((a) => a.key)).toEqual([`event:${seminar}`, `event:${conf}`]);
    const confAud = events.find((a) => a.key === `event:${conf}`)!;
    expect(confAud.name).toBe("Booked Conference 2025");
    expect(confAud.count).toBe(2);
    expect(confAud.event).toMatchObject({ title: "Conference 2025", conference: true });
    expect(events.find((a) => a.key === `event:${seminar}`)!.event?.conference).toBe(false);

    // The per-category opt-out is the only difference under Newsletter.
    const underNewsletter = (await campaigns.listAudiences(admin, "newsletter")).find((a) => a.key === `event:${conf}`)!;
    expect(underNewsletter.count).toBe(3);

    // Neither the event-reminder picker nor the journal's offers another event's bookers.
    expect((await campaigns.listReminderAudiences(admin)).some((a) => a.kind === "event")).toBe(false);
    expect((await campaigns.listJournalCallAudiences(admin, "journal")).some((a) => a.kind === "event")).toBe(false);
  });

  it("a draft keeps the event, and the send reaches exactly the right people", async () => {
    const { conf, came, guest } = await arrange();

    const { id } = await campaigns.saveDraft(admin, { subject: "Conference 2026", blocks: text, audienceKey: `event:${conf}`, category: "event-reminders" });
    const draft = await campaigns.getCampaignForEdit(admin, id);
    expect(draft).toMatchObject({ audienceKey: `event:${conf}`, segment: "Booked Conference 2025", recipientCount: 2, category: "event-reminders" });

    const sent = await campaigns.sendCampaign(admin, id);
    expect(sent.recipientCount).toBe(2);
    const recips = await db.select({ memberId: schema.emailRecipients.memberId }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id));
    expect(recips.map((r) => r.memberId).sort()).toEqual([came, guest].sort());
    const [row] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id));
    expect(row!.segment).toBe("Booked Conference 2025");
    // Everyone with a live place and a record, less the two reached: events-off,
    // no-consent, guest-no-consent, archived and bounced.
    expect(row!.suppressedCount).toBe(5);
  });

  it("an event that has not happened is not an audience", async () => {
    await db.insert(schema.members).values({ id: admin.id, email: "office@example.com", firstName: "Of", lastName: "Fice" });
    const upcoming = await event("Conference 2026", new Date(Date.now() + 60 * DAY));
    await ticket(upcoming, await person("early@example.com"));

    const { id } = await campaigns.saveDraft(admin, { subject: "x", blocks: text, audienceKey: `event:${upcoming}`, category: "event-reminders" });
    const draft = await campaigns.getCampaignForEdit(admin, id);
    expect(draft).toMatchObject({ audienceKey: null, recipientCount: 0 });
    await expect(campaigns.sendCampaign(admin, id)).rejects.toThrow("Choose an audience before sending");
  });

  it("offers the Emails admin an event's audience", async () => {
    const { conf } = await arrange();
    const emailsAdmin = { id: admin.id, role: "emails_admin" as const };
    expect((await campaigns.listAudiences(emailsAdmin, "event-reminders")).some((a) => a.key === `event:${conf}`)).toBe(true);
  });
});

import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { DONATION_FUND } from "../../src/lib/donations.js";

const hasDb = await testDbAvailable();

// WHAT AN ERASURE LEAVES ON AN EVENT.
//
// The retention policy in Outline and the erase dialog say the same thing:
// event attendance is kept "permanently, as a number only", with "no name
// attached afterwards". `event_tickets.member_id` is `on delete set null`, so
// the seat survived the person as the policy wants, but the seat carries its
// own copy of who booked it: the name and email typed at booking, the access
// needs (health information), dietary notes, the guests' names, a Zoom join link and a
// staff-typed cancellation reason. Until this file they all outlived the
// erasure, and the email was still used: cancelling the event afterwards wrote
// to the person who had asked to be forgotten, because `bookingRecipient`
// falls back to the ticket's own address when the person has gone.
//
// Everything below runs through the real booking, erase, attendee-list and
// export services, so a column the erase misses shows up where the office
// would actually see it.

type Sent = { to: string | string[]; subject: string };
const sent: Sent[] = [];

// Email LIVE at the boundary only, so the cancellation path runs for real and
// the test can see who it wrote to.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

// Zoom configured, the API itself replaced: the erase has to tell Zoom to drop
// the registration (Zoom holds their name and email too), and nothing here may
// reach the network.
const zoomCancelled: { meetingId: string; email: string }[] = [];
vi.mock("../../src/services/zoom.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/zoom.js")>();
  return {
    ...actual,
    isZoomConfigured: async () => true,
    addRegistrant: async () => ({ ok: false, reason: "not_configured" }),
    deleteEventMeeting: async () => ({ ok: true }),
    cancelRegistrant: async (meetingId: string, email: string) => {
      zoomCancelled.push({ meetingId, email });
      return { ok: true };
    },
  };
});

// The strings that must not survive. Distinctive on purpose, so a match can
// only be the erased people's own data.
const MAYA = { first: "Maya", last: "Kosch", email: "maya.kosch@example.org", needs: "Hearing loop near the front" };
// Tom is booked by Maya, with his own email, so his place is HIS: each place
// is its own person's. Nobody asked to erase Tom: his
// place stays his. A place Maya booked for somebody before names and emails
// were asked has nobody on it, only her payment, and goes with her.
const GUEST = { name: "Tom Ashdown", email: "tom.ashdown@example.org", needs: "Step-free route for Tom" };
const OLD_GUEST = "Pip Earlier-Guest";
const CANCEL_REASON = "Maya rang: her father is in hospital";
const RHEA = { name: "Rhea Vance", email: "rhea.vance@example.org", needs: "Large print handouts" };
// Dietary notes on a catered event are the person's own words and can be
// health information ("coeliac"), so they go with the place's other text.
const MAYA_DIET = "Coeliac, Maya carries her own bread";
const OLD_GUEST_DIET = "Pip is vegan";
const ERASED = [MAYA.last, MAYA.email, MAYA.needs, OLD_GUEST, CANCEL_REASON, RHEA.name, RHEA.email, RHEA.needs, "zoom.us/w/maya", MAYA_DIET, OLD_GUEST_DIET];

const leaks = (text: string): string[] => ERASED.filter((s) => text.includes(s));

describe.skipIf(!hasDb)("erasing a person who booked events (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let erase: typeof import("../../src/services/member-erase.js");
  let events: typeof import("../../src/services/events.js");
  let attendees: typeof import("../../src/services/event-attendees.js");
  let staff: { id: string; role: "superadmin" };
  let mayaId: string;
  let rheaId: string;
  let eventId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    erase = await import("../../src/services/member-erase.js");
    events = await import("../../src/services/events.js");
    attendees = await import("../../src/services/event-attendees.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    zoomCancelled.length = 0;
    const [office] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "Ada", lastName: "Office" }).returning();
    staff = { id: office!.id, role: "superadmin" };
    const [maya] = await db.insert(schema.members).values({ email: MAYA.email, firstName: MAYA.first, lastName: MAYA.last }).returning();
    mayaId = maya!.id;

    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Time and the clinic",
        slug: "time-and-the-clinic",
        startsAt: new Date(Date.now() + 14 * 86400000),
        published: true,
        bookingOpen: true,
        capacity: 40,
      })
      .returning();
    eventId = ev!.id;
    await db.insert(schema.eventTicketTypes).values({ eventId, label: "Standard", pricePennies: 0, audience: "public", position: 0 });

    // Maya, signed in, books herself, with an access need.
    const own = await events.bookEvent({ id: mayaId, role: "member" }, eventId, {
      ticketLabel: "Standard",
      attendeeName: `${MAYA.first} ${MAYA.last}`,
      attendeeEmail: MAYA.email,
      accessNeeds: MAYA.needs,
    });
    expect(own).toMatchObject({ ok: true });
    // And two places under her payment, as an older booking of several held
    // them: Tom on his own record, with his own need, and one with nobody on
    // it (the shape migration 20260928T153340 leaves).
    const [tom] = await db.insert(schema.members).values({ email: GUEST.email, firstName: "Tom", lastName: "Ashdown", filingState: "contact" }).returning();
    await db.insert(schema.eventTickets).values([
      { eventId, memberId: tom!.id, contributionId: own.ok ? own.contributionId : null, attendeeName: GUEST.name, attendeeEmail: GUEST.email, accessNeeds: GUEST.needs, ticketType: "Standard" },
      { eventId, memberId: null, contributionId: own.ok ? own.contributionId : null, attendeeName: OLD_GUEST, dietaryRequirements: OLD_GUEST_DIET, ticketType: "Standard" },
    ]);
    // The event is catered, and her own place says what she can eat.
    if (own.ok) await db.update(schema.eventTickets).set({ dietaryRequirements: MAYA_DIET }).where(eq(schema.eventTickets.id, own.ticketIds[0]!));

    // A second booking of hers, cancelled by the office with a reason that
    // says something about her.
    const again = await events.bookEvent({ id: mayaId, role: "member" }, eventId, { ticketLabel: "Standard", attendeeName: `${MAYA.first} ${MAYA.last}`, attendeeEmail: MAYA.email });
    expect(again.ok).toBe(true);
    const againId = again.ok ? again.ticketIds[0]! : "";
    expect(await events.cancelTicket(staff, againId, { reason: CANCEL_REASON })).toMatchObject({ ok: true });

    // Rhea books signed out. There is no account, but booking makes her a
    // person (services/events.ts findOrCreatePerson), and that person is what
    // the office erases.
    expect(await events.bookEvent(null, eventId, { ticketLabel: "Standard", attendeeName: RHEA.name, attendeeEmail: RHEA.email, accessNeeds: RHEA.needs })).toMatchObject({ ok: true });
    const [rhea] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, RHEA.email));
    rheaId = rhea!.id;

    // Joan is the control: nobody asked to erase her.
    expect(await events.bookEvent(null, eventId, { ticketLabel: "Standard", attendeeName: "Joan Bardwell", attendeeEmail: "joan@example.org" })).toMatchObject({ ok: true });

    // The event went online after Maya booked, and Zoom registered her seat:
    // a personal join link, and a registration Zoom holds under her address.
    await db.update(schema.events).set({ format: "online", zoomMeetingId: "85012345678" }).where(eq(schema.events.id, eventId));
    await db
      .update(schema.eventTickets)
      .set({ zoomRegistrantId: "reg_maya", zoomJoinUrl: "https://zoom.us/w/maya?tk=abc" })
      .where(and(eq(schema.eventTickets.memberId, mayaId), eq(schema.eventTickets.attendeeEmail, MAYA.email), isNull(schema.eventTickets.cancelledAt)));
  });

  const eraseBoth = async () => {
    expect(await erase.eraseMember(staff, mayaId, `${MAYA.first} ${MAYA.last}`)).toEqual({ ok: true });
    expect(await erase.eraseMember(staff, rheaId, RHEA.name)).toEqual({ ok: true });
  };

  it("keeps every seat as a count, with nothing on it that says whose it was", async () => {
    const before = await attendees.listAttendees(staff, eventId);
    expect(leaks(JSON.stringify(before)), "the fixture has to hold the data before the erase can be shown to remove it").not.toEqual([]);

    await eraseBoth();

    const seats = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, eventId));
    expect(seats, "the seats stay: attendance is kept as a number").toHaveLength(6);
    const anonymous = seats.filter((s) => s.memberId === null);
    expect(anonymous, "Maya's two, the place she booked for somebody before this release, and Rhea's one").toHaveLength(4);
    for (const s of anonymous) {
      expect(
        { name: s.attendeeName, email: s.attendeeEmail, needs: s.accessNeeds, registrant: s.zoomRegistrantId, joinUrl: s.zoomJoinUrl, reason: s.cancellationReason, diet: s.dietaryRequirements },
        `seat ${s.id} still identifies somebody who was erased`,
      ).toEqual({ name: null, email: null, needs: null, registrant: null, joinUrl: null, reason: null, diet: null });
    }
    // What makes it a count is left alone: the type, the cancellation and the
    // payment link the accounts need.
    expect(anonymous.filter((s) => s.cancelledAt !== null)).toHaveLength(1);
    expect(anonymous.every((s) => s.ticketType === "Standard" && s.contributionId !== null)).toBe(true);

    const joan = seats.find((s) => s.attendeeEmail === "joan@example.org");
    expect(joan?.attendeeName, "nobody asked to erase Joan").toBe("Joan Bardwell");
    const tom = seats.find((s) => s.attendeeEmail === GUEST.email);
    expect({ name: tom?.attendeeName, needs: tom?.accessNeeds, person: tom?.memberId != null }, "Tom's place is his, and nobody asked to erase him").toEqual({ name: GUEST.name, needs: GUEST.needs, person: true });

    const after = await attendees.listAttendees(staff, eventId);
    // The attendance numbers do not change shape when somebody is erased. The
    // access-needs and dietary counts do, and should: they count seats with
    // text written on them, and the erased people's text was what went.
    expect(before?.counts.withAccessNeeds, "Maya, her guest and Rhea").toBe(3);
    expect(before?.counts.withDietary, "Maya and the place she booked before names were asked").toBe(2);
    expect(after?.counts).toEqual({ ...before?.counts, withAccessNeeds: 1, withDietary: 0 });
    expect(leaks(JSON.stringify(after))).toEqual([]);
    expect(JSON.stringify(after)).toContain("Joan Bardwell");
  });

  it("tells Zoom to drop her registration, while her address is still known", async () => {
    await eraseBoth();
    expect(zoomCancelled).toEqual([{ meetingId: "85012345678", email: MAYA.email }]);
  });

  it("leaves nothing of them in the attendee export or the whole-database export", async () => {
    await eraseBoth();

    const csv = await attendees.exportEventAttendees(staff, eventId);
    expect(csv?.count, "five booked and one cancelled, the same rows as before").toBe(6);
    expect(leaks(csv?.csv ?? "")).toEqual([]);
    expect(csv?.csv).toContain("Joan Bardwell");

    const { exportPortableDatabase } = await import("../../src/services/portable-export.js");
    const { unzipToText } = await import("./zip-read.js");
    const files = unzipToText((await exportPortableDatabase(staff, { includeConfidential: true })).bytes);
    const found = Object.entries(files).flatMap(([path, text]) => leaks(text).map((s) => `${path}: ${s}`));
    expect(found).toEqual([]);
    expect(files["people.json"]).toContain("Joan Bardwell");

    // And the subject-access export has no record left to find.
    const { exportMemberRecord } = await import("../../src/services/member-export.js");
    expect(await exportMemberRecord(staff, mayaId)).toBeNull();
  });

  it("does not email them when the event is cancelled afterwards", async () => {
    await eraseBoth();
    sent.length = 0;

    expect(await events.cancelEvent(staff, eventId, { reason: "The venue has flooded." })).toMatchObject({ ok: true });

    const to = sent.flatMap((m) => (Array.isArray(m.to) ? m.to : [m.to]));
    expect(to, "Joan is told").toContain("joan@example.org");
    expect(to.filter((a) => a === MAYA.email || a === RHEA.email), "somebody who asked to be forgotten was written to").toEqual([]);
  });

  // The same principle on the money side. Donations brought over from
  // WordPress carry the donor's name, address, message and the office's refund
  // reason in the payment's metadata (scripts/migrate/import-wp-payments-write.ts),
  // and the payments list shows `donorName` whenever there is no person to name.
  // So an erased donor's name came back on Payments, and their address was searchable.
  it("keeps a payment for the accounts, without the donor's name, address, message or refund reason", async () => {
    const [gift] = await db
      .insert(schema.contributions)
      .values({
        memberId: mayaId,
        type: "donation",
        amountPennies: 2500,
        status: "succeeded",
        metadata: {
          wpItemId: 4411,
          fund: "bursary",
          donorName: `${MAYA.first} ${MAYA.last}`,
          donorEmail: MAYA.email,
          message: "In memory of my mother",
          wpRefundReason: `${MAYA.last} gave twice`,
        },
      })
      .returning();

    await eraseBoth();

    const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, gift!.id));
    expect(row?.amountPennies, "HMRC needs the payment").toBe(2500);
    expect(row?.memberId).toBeNull();
    expect(row?.metadata).toEqual({ wpItemId: 4411, fund: "bursary" });

    const { listContributions } = await import("../../src/services/donations.js");
    const listed = (await listContributions(staff)).find((c) => c.id === gift!.id);
    expect(listed).toMatchObject({ donor: "Anonymous", email: null, fund: DONATION_FUND.bursary.label });
  });
});

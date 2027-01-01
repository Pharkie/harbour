import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A mistyped new speaker's address, corrected from the event's editor
// (services/event-speaker-email.ts): by the person who added them, from that
// event, only while nothing else uses the record.
describe.skipIf(!hasDb)("correcting a new speaker's address (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let speakers: typeof import("../../src/services/event-new-speaker.js");
  let correction: typeof import("../../src/services/event-speaker-email.js");
  let events: typeof import("../../src/services/events.js");

  const adminId = "00000000-0000-0000-0000-0000000000a7";
  const otherId = "00000000-0000-0000-0000-0000000000b8";
  const organiser = { id: adminId, role: "events_admin" as const };
  const colleague = { id: otherId, role: "events_admin" as const };
  const conference = { id: adminId, role: "conference_organiser" as const };
  const wrong = "ada@exmaple.example.org";
  const right = "ada@example.org";

  let eventId: string;
  let personId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    speakers = await import("../../src/services/event-new-speaker.js");
    correction = await import("../../src/services/event-speaker-email.js");
    events = await import("../../src/services/events.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: adminId, email: "office@example.com", firstName: "Of", lastName: "Fice" },
      { id: otherId, email: "other@example.com", firstName: "O", lastName: "Ther" },
    ]);
    eventId = await makeEvent("Autumn Seminar");
    const made = await speakers.addNewSpeaker(organiser, { name: "Ada Nkemelu", email: wrong, eventId });
    personId = made.person!.id;
    // Their place on the event, which is not use.
    await db.insert(schema.eventPeople).values({ eventId, memberId: personId });
  });

  const makeEvent = async (title: string) =>
    (await events.createEvent({ id: adminId, role: "superadmin" }, { title, category: "workshop", startsAtLocal: "2027-11-07T09:30" })).id;
  const emailOf = async () => (await db.select({ email: schema.members.email }).from(schema.members).where(eq(schema.members.id, personId)))[0]!.email;
  const correct = (actor = organiser as Parameters<typeof correction.correctSpeakerEmail>[0], over: Record<string, unknown> = {}) =>
    correction.correctSpeakerEmail(actor, { eventId, memberId: personId, email: right, ...over });

  it("offers and saves it, ends links to the old address, and records the event", async () => {
    await db.insert(schema.passwordResetTokens).values({ id: "t1", memberId: personId, purpose: "set-password", expiresAt: new Date(Date.now() + 60_000) });
    await db.insert(schema.eventSpeakerEmails).values({ eventId, kind: "briefing", recipientKey: personId });
    expect(await correction.correctableSpeakerEmail(organiser, eventId, personId)).toBe(wrong);

    expect(await correct(organiser, { email: " Ada@Example.org " })).toEqual({ email: right });

    expect(await emailOf()).toBe(right);
    expect(await db.select().from(schema.passwordResetTokens)).toEqual([]);
    // The briefing that went astray no longer counts as theirs (the event is a draft, so none goes yet).
    expect(await db.select().from(schema.eventSpeakerEmails)).toEqual([]);
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.email_changed"));
    expect(row).toMatchObject({ actorId: adminId, subjectId: personId, detail: { eventId } });
    // Their own correction does not close the door on a second.
    expect(await correction.correctableSpeakerEmail(organiser, eventId, personId)).toBe(right);
  });

  const refused = async (run: () => Promise<unknown>, message?: string) => {
    await expect(run()).rejects.toMatchObject(message ? { message } : { code: "forbidden" });
    expect(await emailOf()).toBe(wrong);
  };
  const inUse = async () => {
    expect(await correction.correctableSpeakerEmail(organiser, eventId, personId)).toBeNull();
    await refused(() => correct(), correction.SPEAKER_RECORD_IN_USE);
  };

  it("🛑 refuses somebody else who may edit the event", async () => {
    await refused(() => correct(colleague), correction.SPEAKER_RECORD_IN_USE);
  });

  it("🛑 refuses from another event", async () => {
    const other = await makeEvent("Spring Seminar");
    await refused(() => correct(organiser, { eventId: other }), correction.SPEAKER_RECORD_IN_USE);
  });

  it("🛑 refuses somebody who may no longer edit the event, and a key", async () => {
    await refused(() => correct(conference));
    await refused(() => correct({ ...organiser, viaKey: { id: "k", name: "k", grants: {} } } as never));
  });

  it("🛑 refuses a contact with no record of who added it for this event", async () => {
    await db.update(schema.auditLog).set({ detail: null }).where(eq(schema.auditLog.action, "member.created"));
    await refused(() => correct(), correction.SPEAKER_RECORD_IN_USE);
  });

  it("🛑 refuses once they have signed in", async () => {
    await db.insert(schema.sessions).values({ id: "s1", memberId: personId, expiresAt: new Date(Date.now() + 60_000) });
    await inUse();
  });

  it("🛑 refuses a customer at Stripe", async () => {
    await db.update(schema.members).set({ stripeCustomerId: "cus_x" }).where(eq(schema.members.id, personId));
    await inUse();
  });

  it("🛑 refuses a payment", async () => {
    await db.insert(schema.contributions).values({ memberId: personId, type: "donation", amountPennies: 500, status: "succeeded" });
    await inUse();
  });

  it("🛑 refuses a booking", async () => {
    await db.insert(schema.eventTickets).values({ eventId, memberId: personId, ticketType: "Full" });
    await inUse();
  });

  it("🛑 refuses a membership, even a pending one", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "t", name: "T", pricePennies: 100 }).returning();
    await db.insert(schema.memberships).values({ memberId: personId, tierId: tier!.id, status: "pending" });
    await inUse();
  });

  it("🛑 refuses somebody on another event", async () => {
    await db.insert(schema.eventPeople).values({ eventId: await makeEvent("Spring Seminar"), memberId: personId });
    await inUse();
  });

  it("🛑 refuses a staff role", async () => {
    await db.insert(schema.memberRoles).values({ memberId: personId, role: "events_admin" });
    await inUse();
  });

  it("🛑 refuses an address somebody else has set since", async () => {
    await db.insert(schema.auditLog).values({ actorId: otherId, actorLabel: "O Ther", action: "member.email_changed", subjectId: personId });
    await inUse();
  });

  it("🛑 refuses an address somebody has, naming nobody", async () => {
    await refused(() => correct(organiser, { email: "other@example.com" }), correction.SPEAKER_ADDRESS_HELD);
  });
});

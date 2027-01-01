import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Zoom off unless a test turns it on; services/zoom.ts is the API client.
const zoom = vi.hoisted(() => ({ on: false, fail: false, cancelled: [] as string[] }));
vi.mock("../../src/services/zoom.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/zoom.js")>()),
  isZoomConfigured: async () => zoom.on,
  cancelRegistrant: async (_meeting: string, email: string) => {
    if (zoom.fail) throw new Error("Zoom is down");
    zoom.cancelled.push(email);
    return { ok: true };
  },
  addRegistrant: async () => ({ ok: false, reason: "error" }),
}));

const hasDb = await testDbAvailable();

// Set before the services load: services/ses.ts reads these once. SES is the
// only thing replaced, by a fetch that records whom it was asked to write to.
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_ONLY_TO: "ada@example.org",
  EMAIL_REDIRECT_TO: "",
  UNSUBSCRIBE_SECRET: "speaker-email-integration-secret",
} as const;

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

  const before: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;
  let sentTo: string[] = [];

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    speakers = await import("../../src/services/event-new-speaker.js");
    correction = await import("../../src/services/event-speaker-email.js");
    events = await import("../../src/services/events.js");
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(ENV)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
    await resetDb();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  beforeEach(async () => {
    await resetDb();
    Object.assign(zoom, { on: false, fail: false, cancelled: [] });
    sentTo = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      if (url.endsWith("/v2/email/account")) return Response.json({ SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 0 } });
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      sentTo.push(...((JSON.parse(raw) as { Destination?: { ToAddresses?: string[] } }).Destination?.ToAddresses ?? []));
      return Response.json({ MessageId: `msg-${sentTo.length}` });
    }) as typeof globalThis.fetch;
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

  it("🛑 refuses a record another was merged into", async () => {
    await db.insert(schema.members).values({ email: "merged+1@deleted.invalid", firstName: "A", lastName: "N", deletedAt: new Date(), mergedIntoId: personId });
    await inUse();
  });

  it("🛑 refuses a former address this correction did not leave", async () => {
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId: personId, audienceId: "aud1", email: "before@example.org", createdAt: new Date("2026-01-01") });
    await inUse();
  });

  it("lets the same person correct it a second time, with the mailing list set up", async () => {
    const { setExtensionSettings } = await import("../../src/services/extensions.js");
    await setExtensionSettings({ id: adminId, role: "superadmin" }, "mailchimp", { audienceId: "aud1" });
    await correct(organiser, { email: "ada@typo.example.org" });
    await correct();
    expect(await emailOf()).toBe(right);
    expect(await db.select().from(schema.mailchimpFormerAddresses)).toHaveLength(2);
  });

  it("forgets that the old address was confirmed", async () => {
    await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(eq(schema.members.id, personId));
    await correct();
    const [m] = await db.select({ at: schema.members.emailVerifiedAt }).from(schema.members).where(eq(schema.members.id, personId));
    expect(m!.at).toBeNull();
  });

  const publishedOnline = async (over: Partial<typeof schema.events.$inferInsert> = {}) => {
    await db.update(schema.events).set({ published: true, format: "online", zoomMeetingId: "8001", ...over }).where(eq(schema.events.id, eventId));
    zoom.on = true;
  };
  const ledger = async () => (await db.select({ kind: schema.eventSpeakerEmails.kind }).from(schema.eventSpeakerEmails)).map((r) => r.kind).sort();

  it("on a published event still to come, cancels the old Zoom place and sends the briefing again", async () => {
    await publishedOnline();
    await db.insert(schema.eventSpeakerEmails).values([
      { eventId, kind: "briefing", recipientKey: personId },
      { eventId, kind: "day-before", recipientKey: personId },
    ]);
    await correct();
    expect(zoom.cancelled).toEqual([wrong]);
    expect(sentTo).toEqual([right]);
    expect(await ledger()).toEqual(["briefing", "day-before"]);
  });

  it("cancels the old Zoom place though the first briefing never went", async () => {
    await publishedOnline();
    await correct();
    expect(zoom.cancelled).toEqual([wrong]);
    expect(sentTo).toEqual([right]);
  });

  it("corrects somebody just added, and the save then briefs the corrected address once", async () => {
    await db.delete(schema.eventPeople);
    await publishedOnline();
    await correct();
    expect(sentTo).toEqual([]);
    await events.updateEvent({ id: adminId, role: "superadmin" }, eventId, { people: [{ memberId: personId, role: "speaker", name: "Ada Nkemelu" }] });
    expect(sentTo).toEqual([right]);
  });

  it("sends the briefing though Zoom will not cancel", async () => {
    await publishedOnline();
    await db.insert(schema.eventSpeakerEmails).values({ eventId, kind: "briefing", recipientKey: personId });
    zoom.fail = true;
    await correct();
    expect(sentTo).toEqual([right]);
  });

  it("sends nothing for an event that has happened", async () => {
    await publishedOnline({ startsAt: new Date("2020-01-01"), endsAt: null });
    await correct();
    expect(sentTo).toEqual([]);
  });

  it("sends nothing for a cancelled event", async () => {
    await publishedOnline({ cancelledAt: new Date() });
    await correct();
    expect(sentTo).toEqual([]);
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-erase-leftovers-"));

const hasDb = await testDbAvailable();

// What an erasure used to leave behind: words the office typed on a refund, and
// rows that carry the person's address with nobody attached.
describe.skipIf(!hasDb)("what an erasure leaves of a person (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let erase: typeof import("../../src/services/member-erase.js");
  let merge: typeof import("../../src/services/member-merge.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  const TYPED = "Event booking cancelled: Maya is in hospital";

  beforeAll(async () => {
    db = await getTestDb();
    erase = await import("../../src/services/member-erase.js");
    merge = await import("../../src/services/member-merge.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "o@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
  });

  const person = async (email: string) =>
    (await db.insert(schema.members).values({ email, firstName: "Maya", lastName: "Kosch" }).returning({ id: schema.members.id }))[0]!.id;
  const payment = async (values: Partial<typeof import("../../src/db/schema/index.js").contributions.$inferInsert>) =>
    (await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 4000, status: "succeeded", ...values }).returning({ id: schema.contributions.id }))[0]!.id;
  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;

  it("takes the typed words off a refund note, keeping the flag on money still owed", async () => {
    const maya = await person("maya@example.org");
    const owed = await payment({ memberId: maya, refundNote: TYPED });
    const given = await payment({ memberId: maya, status: "refunded", refundNote: TYPED });

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(owed)).refundNote).toBe("Refund owed");
    expect((await row(given)).refundNote).toBeNull();
  });

  it("keeps the unconfirmed note, which a later confirmation clears", async () => {
    const maya = await person("maya@example.org");
    const { UNCONFIRMED_REFUND_NOTE } = await import("../../src/services/stripe-refunds.js");
    const waiting = await payment({ memberId: maya, refundNote: UNCONFIRMED_REFUND_NOTE, refundAmountPennies: 1000, metadata: { refundUnconfirmed: { "0": 1000 } } });

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(waiting)).refundNote).toBe(UNCONFIRMED_REFUND_NOTE);
  });

  it("does the same for a payment made by a record merged into the person", async () => {
    const keep = await person("keep@example.org");
    const dup = await person("dup@example.org");
    const owed = await payment({ memberId: dup, refundNote: TYPED });
    await merge.mergeMembers(actor, keep, dup);

    expect(await erase.eraseMember(actor, keep, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(owed)).refundNote).toBe("Refund owed");
  });

  it("scrubs a signed-out donation and a guest's place held under their address", async () => {
    const maya = await person("maya@example.org");
    const gift = await payment({ type: "donation", metadata: { fund: "general", donorName: "Maya Kosch", donorEmail: "Maya@example.org" } });
    const [ev] = await db.insert(schema.events).values({ slug: "talk", title: "Talk", startsAt: new Date("2027-01-10T10:00:00Z") }).returning({ id: schema.events.id });
    const [seat] = await db.insert(schema.eventTickets).values({ eventId: ev!.id, attendeeName: "Maya Kosch", attendeeEmail: "maya@example.org" }).returning({ id: schema.eventTickets.id });

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(gift)).metadata).toEqual({ fund: "general" });
    const [left] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.id, seat!.id));
    expect(left).toMatchObject({ attendeeName: null, attendeeEmail: null });
  });

  it("🛑 leaves a partner's place and donation under a shared address, and says how many", async () => {
    const maya = await person("home@example.org");
    const [ev] = await db.insert(schema.events).values({ slug: "talk", title: "Talk", startsAt: new Date("2027-01-10T10:00:00Z") }).returning({ id: schema.events.id });
    const seat = async (attendeeName: string | null) =>
      (await db.insert(schema.eventTickets).values({ eventId: ev!.id, attendeeName, attendeeEmail: "home@example.org" }).returning({ id: schema.eventTickets.id }))[0]!.id;
    const gift = (donorName: string) => payment({ type: "donation", metadata: { donorName, donorEmail: "home@example.org" } });
    const partnerSeat = await seat("Sam Kosch");
    const ownSeat = await seat("  maya   KOSCH ");
    // A surname alone or no name could be anybody's at that address.
    const unsure = [await seat("Kosch"), await seat(null)];
    const notice = await import("../../src/services/staff-change-notice.js");
    const sent = vi.spyOn(notice, "sendStaffNotice").mockResolvedValue(true);
    const partnerGift = await gift("Sam Kosch");
    const ownGift = await gift("Maya Kosch");

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    const email = async (id: string) => (await db.select({ email: schema.eventTickets.attendeeEmail }).from(schema.eventTickets).where(eq(schema.eventTickets.id, id)))[0]!.email;
    expect(await email(partnerSeat)).toBe("home@example.org");
    for (const id of unsure) expect(await email(id)).toBe("home@example.org");
    expect(await email(ownSeat)).toBeNull();
    expect((await row(partnerGift)).metadata).toEqual({ donorName: "Sam Kosch", donorEmail: "home@example.org" });
    expect((await row(ownGift)).metadata).toEqual({});
    const [entry] = await db.select({ detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted"));
    const listed = { eventPlaces: expect.arrayContaining([partnerSeat, ...unsure]), payments: [partnerGift] };
    expect(entry!.detail!.leftUnderTheirAddress).toEqual(listed);
    const [check] = await db.select({ detail: schema.auditLog.detail, label: schema.auditLog.subjectLabel }).from(schema.auditLog).where(eq(schema.auditLog.action, "member.erase_rows_left"));
    expect(check).toEqual({ detail: listed, label: null });
    expect(sent).toHaveBeenCalledTimes(1);
    const { what } = sent.mock.calls[0]![0];
    for (const id of [partnerSeat, ...unsure, partnerGift]) expect(what).toContain(id);
    expect(what).not.toMatch(/Kosch|example\.org/);
    sent.mockRestore();
  });

  it("matches a merged duplicate's own address, which the merge replaced", async () => {
    const keep = await person("keep@example.org");
    const dup = await person("old@example.org");
    await merge.mergeMembers(actor, keep, dup);
    const gift = await payment({ type: "donation", metadata: { fund: "general", donorName: "Maya Kosch", donorEmail: "old@example.org" } });

    expect(await erase.eraseMember(actor, keep, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(gift)).metadata).toEqual({ fund: "general" });
  });

  it("sends nothing when nothing is left", async () => {
    const notice = await import("../../src/services/staff-change-notice.js");
    const sent = vi.spyOn(notice, "sendStaffNotice").mockResolvedValue(true);
    const maya = await person("maya@example.org");

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    expect(sent).not.toHaveBeenCalled();
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.erase_rows_left"))).toHaveLength(0);
    sent.mockRestore();
  });

  it("🛑 takes no address from a merge line naming anything but a record merged into this one", async () => {
    const maya = await person("maya@example.org");
    await db.insert(schema.memberNotes).values({ memberId: maya, author: "Merge", body: `Merged in duplicate record: Maya Kosch <other@example.org> (was id ${maya}).` });
    const gift = await payment({ type: "donation", metadata: { donorName: "Maya Kosch", donorEmail: "other@example.org" } });

    expect(await erase.eraseMember(actor, maya, "Maya Kosch")).toEqual({ ok: true });
    expect((await row(gift)).metadata).toHaveProperty("donorEmail", "other@example.org");
  });

  it("clears the notes left by earlier erasures only when told to", async () => {
    const owed = await payment({ refundNote: "Event cancelled: Maya is in hospital" });
    const machine = await payment({ refundNote: "Refund owed — Stripe was not configured when this was cancelled." });
    const held = await payment({ memberId: await person("still@example.org"), refundNote: TYPED });

    expect(await erase.clearLeftRefundNotes({ commit: false })).toEqual([owed]);
    expect((await row(owed)).refundNote).toContain("hospital");
    expect(await erase.clearLeftRefundNotes({ commit: true })).toEqual([owed]);
    expect((await row(owed)).refundNote).toBe("Refund owed");
    expect((await row(machine)).refundNote).toContain("Stripe was not configured");
    expect((await row(held)).refundNote).toBe(TYPED);
  });
});

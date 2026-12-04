import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * WHO PAID, AND WHAT A TICKET WAS FOR, ON THE MONEY LIST.
 *
 * "Member" is a member WHEN THEY PAID (a membership period covering the
 * payment), never "has a person record": a guest's booking and a signed-out
 * gift whose email matched somebody carry a record too. A membership payment
 * is a member's by what it is. A ticket names its event on the list, the
 * payment and the Treasurer's CSV.
 */
describe.skipIf(!hasDb)("payer and event on the money list (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let donations: typeof import("../../src/services/donations.js");

  const treasurer = { id: "00000000-0000-4000-8000-0000000005ed", role: "treasurer" } as never;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    donations = await import("../../src/services/donations.js");
    await resetDb();
    const [lapsed, guest, joiner] = await db
      .insert(schema.members)
      .values([
        { email: "orla.brennan@example.org", firstName: "Orla", lastName: "Brennan", fullName: "Orla Brennan" },
        { email: "tomas.reyes@example.org", firstName: "Tomas", lastName: "Reyes" },
        { email: "ines.varga@example.org", firstName: "", lastName: "", fullName: "Inès Varga" },
      ])
      .returning({ id: schema.members.id });
    // A member through 2025 who has lapsed since.
    await db.insert(schema.membershipPeriods).values({ memberId: lapsed!.id, startedAt: new Date("2024-01-01T00:00:00Z"), endedAt: new Date("2026-01-01T00:00:00Z"), source: "harbour" });
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Anxiety and Freedom", slug: "anxiety-and-freedom", startsAt: new Date("2026-06-20T10:00:00Z"), published: true })
      .returning({ id: schema.events.id });

    const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
    const rows = await db
      .insert(schema.contributions)
      .values([
        { memberId: lapsed!.id, type: "donation", amountPennies: 2500, status: "succeeded", metadata: { fund: "general" }, createdAt: at("2025-05-01") },
        { memberId: lapsed!.id, type: "donation", amountPennies: 2500, status: "succeeded", metadata: { fund: "general" }, createdAt: at("2026-05-01") },
        { memberId: guest!.id, type: "event_ticket", amountPennies: 4000, status: "succeeded", metadata: { eventId: ev!.id, ticket: "Non-member" }, createdAt: at("2026-05-02") },
        { memberId: joiner!.id, type: "subscription", amountPennies: 9500, status: "succeeded", createdAt: at("2026-05-03") },
        { memberId: null, type: "event_ticket", amountPennies: 4000, status: "succeeded", metadata: { eventId: "not-a-uuid" }, createdAt: at("2026-05-04") },
      ])
      .returning({ id: schema.contributions.id });
    [ids.whileMember, ids.afterLapse, ids.guestTicket, ids.subscription, ids.oddTicket] = rows.map((r) => r.id) as [string, string, string, string, string];
    ids.event = ev!.id;
  });
  afterAll(async () => resetDb());

  it("says Member only of a payment made while a member", async () => {
    const byId = new Map((await donations.listContributions(treasurer)).map((r) => [r.id, r]));
    expect(byId.get(ids.whileMember!)).toMatchObject({ donor: "Orla Brennan", paidAsMember: true });
    expect(byId.get(ids.afterLapse!)).toMatchObject({ donor: "Orla Brennan", paidAsMember: false });
    // A guest booker has a person record and is not a member.
    expect(byId.get(ids.guestTicket!)).toMatchObject({ donor: "Tomas Reyes", paidAsMember: false });
    expect(byId.get(ids.guestTicket!)!.memberId).not.toBeNull();
    // The name is the one field, a mononym-safe `nameOf`, not first + last.
    expect(byId.get(ids.subscription!)).toMatchObject({ donor: "Inès Varga", paidAsMember: true });
  });

  it("names a ticket's event, and nothing for a ticket whose event it cannot find", async () => {
    const byId = new Map((await donations.listContributions(treasurer)).map((r) => [r.id, r]));
    expect(byId.get(ids.guestTicket!)!.event).toEqual({ id: ids.event, title: "Anxiety and Freedom" });
    expect(byId.get(ids.oddTicket!)!.event).toBeNull();
    expect(byId.get(ids.whileMember!)!.event).toBeNull();
    expect((await donations.getContribution(treasurer, ids.guestTicket!))?.event?.title).toBe("Anxiety and Freedom");
  });

  it("says the same in the CSV", async () => {
    const { csv } = await donations.exportPayments(treasurer, [ids.guestTicket!, ids.whileMember!]);
    const [header, ticket, gift] = csv.split("\n");
    const cols = header!.split(",");
    const cell = (line: string, name: string) => line.split(",")[cols.indexOf(name)];
    expect(cell(ticket!, "Member")).toBe("Non-member");
    expect(cell(ticket!, "Event")).toBe("Anxiety and Freedom");
    expect(cell(gift!, "Member")).toBe("Member");
    expect(cell(gift!, "Event")).toBe("");
  });
});

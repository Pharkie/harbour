import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { opensRecord, STAFF_ROLES } from "../../src/lib/capabilities.js";
import { asFullRecord, memberFieldVisible } from "../../src/lib/member-admin.js";
import { deriveStatus } from "../../src/lib/member-status.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A PERSON WHO NEVER JOINED IS NOT A "Former member" (#749).
 *
 * `getMemberForAdmin` must not send `displayStatus: null` for anybody with no
 * membership row: the record screen's fallback, `deriveStatus(storedStatus)`,
 * reads null as lapsed, which would label an event booker opened by URL, or a
 * subscriber, an ex-member on their own record, by every role.
 *
 * The record says what the People list says: "Event attendee" for a booker,
 * "Non-member" for anybody else without a membership. A role that may not read
 * the membership gets member-or-not only, and the screen's fallback turns "not
 * a member" into "Non-member".
 *
 * Every role's expectation comes from the field table, never from its name.
 */
describe.skipIf(!hasDb)("a never-member's record says what is true (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members.js");

  const actorId = (role: string) => `00000000-0000-4000-8000-${(0xa11 + STAFF_ROLES.indexOf(role as never)).toString(16).padStart(12, "0")}`;
  const BOOKER_ID = "00000000-0000-4000-8000-00000000b00c";
  const SUBSCRIBER_ID = "00000000-0000-4000-8000-00000000505b";
  const LAPSED_ID = "00000000-0000-4000-8000-0000000001a9";

  /** The roles that open a person's record at all. */
  const RECORD_ROLES = STAFF_ROLES.filter((r) => opensRecord(r));

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members.js");

    await db.insert(schema.members).values([
      ...STAFF_ROLES.map((role) => ({ id: actorId(role), email: `${role}@example.org`, firstName: "Staff", lastName: role })),
      { id: BOOKER_ID, email: "booker@example.org", firstName: "Bea", lastName: "Booker" },
      { id: SUBSCRIBER_ID, email: "subscriber@example.org", firstName: "Sol", lastName: "Subscriber" },
      { id: LAPSED_ID, email: "lapsed@example.org", firstName: "Lou", lastName: "Lapsed" },
    ] as never);

    const [event] = await db
      .insert(schema.events)
      .values({ slug: "never-member-talk", title: "A talk", startsAt: new Date(Date.now() + 30 * 86_400_000) } as never)
      .returning({ id: schema.events.id });
    await db.insert(schema.eventTickets).values({ eventId: event!.id, memberId: BOOKER_ID, ticketType: "Free" } as never);

    // The control: somebody who really was a member still reads as one.
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({
      memberId: LAPSED_ID,
      tierId: tier!.id,
      status: "lapsed",
      renewalType: "manual",
      startedAt: new Date(Date.now() - 800 * 86_400_000),
      currentPeriodEnd: new Date(Date.now() - 400 * 86_400_000),
    } as never);
  });

  afterAll(async () => {
    await resetDb();
  });

  const actorFor = (role: string) => ({ id: actorId(role), role }) as unknown as Parameters<typeof members.getMemberForAdmin>[0];

  it("gives a role that reads the membership the People list's words", async () => {
    const readers = RECORD_ROLES.filter((r) => memberFieldVisible(r, "displayStatus"));
    expect(readers.length, "no role reads the membership, so this proves nothing").toBeGreaterThan(0);
    for (const role of readers) {
      const booker = await members.getMemberForAdmin(actorFor(role), BOOKER_ID);
      const subscriber = await members.getMemberForAdmin(actorFor(role), SUBSCRIBER_ID);
      const lapsed = await members.getMemberForAdmin(actorFor(role), LAPSED_ID);
      expect(booker!.displayStatus, `${role}: an event booker`).toBe("Event attendee");
      expect(subscriber!.displayStatus, `${role}: nobody with a booking or a membership`).toBe("Non-member");
      expect(lapsed!.displayStatus, `${role}: the control, a real former member`).toBe("Former member");
    }
  });

  it("leaves a role that reads member-or-not only with Non-member, not Former member", async () => {
    const basicOnly = RECORD_ROLES.filter((r) => !memberFieldVisible(r, "displayStatus"));
    expect(basicOnly.length, "every role reads the membership, so this proves nothing").toBeGreaterThan(0);
    for (const role of basicOnly) {
      for (const id of [BOOKER_ID, SUBSCRIBER_ID]) {
        const rec = await members.getMemberForAdmin(actorFor(role), id);
        expect(rec, `${role} could not open the record`).toBeTruthy();
        expect("displayStatus" in rec!, `${role} was sent the membership`).toBe(false);
        expect(rec!.member).toBe(false);
        // What MemberDetail draws when displayStatus is absent: member or not,
        // and "not" from the same function, with the absent membership blank.
        const full = asFullRecord(rec!);
        const drawn = full.displayStatus ?? (full.member ? "Active" : deriveStatus(full.storedStatus));
        expect(drawn, `${role}: the record's status tag`).toBe("Non-member");
      }
    }
  });
});

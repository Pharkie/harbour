import type Stripe from "stripe";
import { describe, expect, it } from "vitest";

import { EVENT_SEAT_HOLD_MINUTES, seatHeldLine, seatHoldExpiresAt } from "../../src/lib/event-seat-hold.js";
import { planSettlement } from "../../src/services/stripe.js";

/**
 * The 30-minute hold on a paid event place: when it ends,
 * and the line Stripe's page shows about it.
 *
 * 🛑 THE TIME ON STRIPE'S PAGE IS UK TIME, AND THE BOX IS UTC. A line built
 * from the server's own clock would tell a buyer in July that their place is
 * held until an hour earlier than it is. The clock-change cases are the ones a
 * `getHours()` would get wrong twice a year.
 */
const MINUTE = 60_000;
const at = (iso: string) => new Date(iso);

describe("seatHoldExpiresAt", () => {
  it("booked at 14:00:30 in summer, held until 14:32", () => {
    // 13:00:30 UTC is 14:00:30 BST. Thirty minutes, one of margin, rounded up.
    const expires = seatHoldExpiresAt(at("2026-07-01T13:00:30Z"));
    expect(expires.toISOString()).toBe("2026-07-01T13:32:00.000Z");
    expect(seatHeldLine(expires)).toBe("Your place is held until 14:32");
  });

  it("says GMT in winter", () => {
    const expires = seatHoldExpiresAt(at("2026-12-01T14:00:30Z"));
    expect(seatHeldLine(expires)).toBe("Your place is held until 14:32");
  });

  it("names the real time when the clocks go BACK inside the hold (25 Oct 2026)", () => {
    // 00:45 UTC is 01:45 BST; at 01:00 UTC the clocks go back to GMT, so the
    // hold ends at 01:16 GMT, which LOOKS earlier than the booking and is not.
    const expires = seatHoldExpiresAt(at("2026-10-25T00:45:00Z"));
    expect(expires.toISOString()).toBe("2026-10-25T01:16:00.000Z");
    expect(seatHeldLine(expires)).toBe("Your place is held until 01:16");
  });

  it("names the real time when the clocks go FORWARD inside the hold (28 Mar 2027)", () => {
    // 00:45 UTC is 00:45 GMT; at 01:00 UTC the clocks jump to BST.
    const expires = seatHoldExpiresAt(at("2027-03-28T00:45:00Z"));
    expect(seatHeldLine(expires)).toBe("Your place is held until 02:16");
  });

  it("writes midnight as 00, not 24", () => {
    expect(seatHeldLine(seatHoldExpiresAt(at("2026-12-31T23:40:00Z")))).toBe("Your place is held until 00:11");
  });

  it("is always a whole minute, and never inside Stripe's 30-minute floor", () => {
    // 🛑 THE FLOOR IS WHY THE MARGIN EXISTS. Stripe measures `expires_at` from
    // its own clock, later than ours by the request's round trip, and refuses a
    // Session under 30 minutes. A refused Session releases the booking, so a
    // hold one second short would fail EVERY paid booking, not just this one.
    const start = at("2026-07-01T13:00:00Z").getTime();
    for (let ms = 0; ms < 2 * MINUTE; ms += 997) {
      const now = new Date(start + ms);
      const held = seatHoldExpiresAt(now).getTime() - now.getTime();
      expect(seatHoldExpiresAt(now).getTime() % MINUTE).toBe(0);
      expect(held).toBeGreaterThan((EVENT_SEAT_HOLD_MINUTES + 1) * MINUTE - 1);
      expect(held).toBeLessThanOrEqual((EVENT_SEAT_HOLD_MINUTES + 2) * MINUTE);
    }
  });
});

describe("planSettlement: checkout.session.expired", () => {
  const TICKET = "11111111-1111-4111-8111-111111111111";
  const GIFT = "22222222-2222-4222-8222-222222222222";
  const expired = (object: Record<string, unknown>) => planSettlement({ type: "checkout.session.expired", data: { object } } as unknown as Stripe.Event);

  it("releases an event booking, gift and all", () => {
    expect(
      expired({ id: "cs_1", mode: "payment", status: "expired", client_reference_id: TICKET, metadata: { contributionId: TICKET, contributionType: "event_ticket", alsoContributionIds: GIFT } }),
    ).toEqual({ kind: "release_expired_booking", contributionIds: [TICKET, GIFT], sessionId: "cs_1" });
  });

  it("releases a ticket on its own", () => {
    expect(expired({ id: "cs_2", mode: "payment", status: "expired", metadata: { contributionId: TICKET, contributionType: "event_ticket" } })).toEqual({
      kind: "release_expired_booking",
      contributionIds: [TICKET],
      sessionId: "cs_2",
    });
  });

  it("leaves every other expired Session alone: memberships, purchases, donations and fees keep their 24 hours", () => {
    for (const contributionType of ["donation", "article_purchase", "issue_purchase", "registration_fee"]) {
      expect(expired({ id: "cs_3", mode: "payment", status: "expired", metadata: { contributionId: TICKET, contributionType } }).kind).toBe("ignore");
    }
    expect(expired({ id: "cs_4", mode: "subscription", status: "expired", metadata: { memberId: TICKET } }).kind).toBe("ignore");
    expect(expired({ id: "cs_5", mode: "setup", status: "expired", metadata: { memberId: TICKET } }).kind).toBe("ignore");
  });

  it("never acts on a Session that says it completed", () => {
    expect(expired({ id: "cs_6", mode: "payment", status: "complete", metadata: { contributionId: TICKET, contributionType: "event_ticket" } }).kind).toBe("ignore");
  });

  it("ignores a Session that names no contribution", () => {
    expect(expired({ id: "cs_7", mode: "payment", status: "expired", metadata: { contributionType: "event_ticket" } }).kind).toBe("ignore");
  });
});

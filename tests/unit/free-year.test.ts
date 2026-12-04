import { describe, expect, it } from "vitest";

import { awaitsApproval, freeYearStage, FREE_YEAR_STAGE_LABEL, FREE_YEAR_WAITS } from "../../src/lib/free-year.js";
import { memberStatusLabel } from "../../src/lib/member-status.js";
import { FREE_FIRST_YEAR_MONTHS, tierRatesLine } from "../../src/lib/membership-tiers.js";

/**
 * The free first year's state machine, and the home page's rates line.
 *
 * 🛑 THE STAGE IS DERIVED, NEVER STORED. There is deliberately no
 * `introductory_stage` enum — a summary column can disagree with what it
 * summarises, which is how two screens start answering the same question
 * differently. These cases are what "derived" has to mean.
 *
 * 🛑 AND `memberships.status` IS READ FOR THE TWO WAITS ONLY. The asymmetry is
 * the whole of the difference between a QUEUE and a piece of HISTORY, and it is
 * asserted in both directions below.
 */

const T = (iso: string) => new Date(iso);

describe("freeYearStage", () => {
  it("is null for every membership that is not an application", () => {
    // Which is all of them but a handful: a paid join, an office-made row, an
    // abandoned checkout. `introductory_applied_at` is the one thing that says
    // the membership secretary owns this row.
    expect(freeYearStage({ introductoryAppliedAt: null, introductoryApprovedAt: null, introductoryDeclinedAt: null, emailVerifiedAt: null, status: "pending" })).toBeNull();
    // Even for somebody whose address happens to be confirmed.
    expect(freeYearStage({ introductoryAppliedAt: null, introductoryApprovedAt: null, introductoryDeclinedAt: null, emailVerifiedAt: T("2026-09-01"), status: "pending" })).toBeNull();
  });

  it("waits for the APPLICANT until the address is confirmed", () => {
    const f = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: null, introductoryDeclinedAt: null, emailVerifiedAt: null, status: "pending" };
    expect(freeYearStage(f)).toBe("awaiting_verification");
    // 🛑 NOT IN THE OFFICE'S QUEUE. There is nothing for the office to do until
    // the applicant has proved the address is theirs, and a queue that filled up
    // with unconfirmed addresses is a queue nobody can work down.
    expect(awaitsApproval(f)).toBe(false);
  });

  it("waits for the OFFICE once it is", () => {
    const f = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: null, introductoryDeclinedAt: null, emailVerifiedAt: T("2026-09-02"), status: "pending" };
    expect(freeYearStage(f)).toBe("awaiting_approval");
    expect(awaitsApproval(f)).toBe(true);
  });

  it("stops waiting for anybody once the row has left `pending`", () => {
    // 🛑 THE TWO WAITS ARE CLAIMS ABOUT A QUEUE, and only a `pending` row is in
    // one. An applicant who pays instead — a stale tab, a hand-made POST —
    // carries the same `introductory_applied_at` on a row the Stripe webhook has
    // flipped to `active` with a subscription on it, and People must not offer the
    // office an Approve button over a membership that has been bought.
    const applied = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: null, introductoryDeclinedAt: null, emailVerifiedAt: T("2026-09-02") };
    expect(freeYearStage({ ...applied, status: "active" })).toBeNull();
    expect(awaitsApproval({ ...applied, status: "active" })).toBe(false);
    // The same for the earlier wait, and for a row the office has cancelled.
    expect(freeYearStage({ ...applied, emailVerifiedAt: null, status: "active" })).toBeNull();
    expect(freeYearStage({ ...applied, status: "cancelled" })).toBeNull();
  });

  it("is granted once approved, whatever else moves afterwards", () => {
    // 🛑 THE STATUS DOES NOT REACH A DECIDED APPLICATION. A granted year lapses
    // at its anniversary and the office can cancel it — this fixture is
    // `lapsed` — and reading the status here would make a lapsed free-year
    // member stop reading as "granted", which is a claim about history rather
    // than about a queue.
    const f = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: T("2026-09-05"), introductoryDeclinedAt: null, emailVerifiedAt: T("2026-09-02"), status: "lapsed" };
    expect(freeYearStage(f)).toBe("granted");
    expect(awaitsApproval(f)).toBe(false);
  });

  it("is declined once the office has said no, and out of the queue with it", () => {
    const f = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: null, introductoryDeclinedAt: T("2026-09-06"), emailVerifiedAt: T("2026-09-02"), status: "pending" };
    expect(freeYearStage(f)).toBe("declined");
    expect(awaitsApproval(f)).toBe(false);
  });

  it("lets an approval overrule a decline, because the office may change its mind", () => {
    // `approveFreeYear` clears the refusal, so the two stamps should never both
    // be set — and if they ever were, the member holding a granted year is the
    // fact that matters.
    const f = { introductoryAppliedAt: T("2026-09-01"), introductoryApprovedAt: T("2026-09-07"), introductoryDeclinedAt: T("2026-09-06"), emailVerifiedAt: T("2026-09-02"), status: "pending" };
    expect(freeYearStage(f)).toBe("granted");
  });

  it("names each stage once, and offers both waits as a facet", () => {
    expect(Object.keys(FREE_YEAR_STAGE_LABEL).sort()).toEqual(["awaiting_approval", "awaiting_verification", "declined", "granted"]);
    // 🛑 BOTH, IN THE ORDER THEY HAPPEN. One is somebody the office may want to
    // chase and the other is somebody the office is holding up — and a group
    // with a single live option does not render at all (`FacetGroup`).
    expect(FREE_YEAR_WAITS).toEqual(["awaiting_verification", "awaiting_approval"]);
    // The two DECIDED stages are deliberately absent: a granted year is a
    // membership the Membership facet already finds by its tier, and a declined
    // one is nobody's queue.
    expect(FREE_YEAR_WAITS).not.toContain("granted");
    expect(FREE_YEAR_WAITS).not.toContain("declined");
  });
});

describe("tierRatesLine", () => {
  // 🛑 READ FROM THE TIERS, NOT TYPED. A literal "£50/yr UK · £60 international ·
  // £35 student" on the home page drifts the moment anyone edits a price, and
  // contradicts the Membership page's free student year.
  it("reads the tiers, and folds the offer in where a tier grants one", () => {
    expect(
      tierRatesLine([
        { name: "UK member", pricePennies: 5000, introductoryFreeMonths: null },
        { name: "International member", pricePennies: 6000, introductoryFreeMonths: null },
        { name: "Student member", pricePennies: 3500, introductoryFreeMonths: 12 },
      ]),
    ).toBe("£50 UK member · £60 International member · £35 Student member (first year free)");
  });

  it("says nothing when there are no tiers to say it about", () => {
    // Every tier archived or unfeatured. The line is absent rather than a stray
    // separator, which is what the page's own conditional relies on.
    expect(tierRatesLine([])).toBe("");
  });

  it("counts months plainly when the offer is not a year", () => {
    expect(tierRatesLine([{ name: "Trainee", pricePennies: 2000, introductoryFreeMonths: 3 }])).toBe("£20 Trainee (first 3 months free)");
  });
});

/**
 * ONE TERM FOR ONE STATE: "Awaiting approval".
 *
 * The People facet that filters for these applications, the row it returns,
 * the record header and the applicant's own account card all name it the same
 * way. "Pending" in some and "Awaiting approval" in others would both be true,
 * which is worse than one of them being wrong: the office and the screen could
 * not name the same queue.
 */
describe("memberStatusLabel", () => {
  it("names the wait an application is actually in", () => {
    expect(memberStatusLabel("Pending", "awaiting_approval")).toBe("Awaiting approval");
    expect(memberStatusLabel("Pending", "awaiting_verification")).toBe("Awaiting email confirmation");
    // A declined application sits `pending` for ever, and "Pending" says the
    // office has not looked at it. It has.
    expect(memberStatusLabel("Pending", "declined")).toBe("Application declined");
  });

  it("leaves a pending join with no application alone", () => {
    // 🛑 THE OTHER PENDING, which is the one this rule must not touch: a join
    // whose first payment has not landed. A different wait with a different fix.
    expect(memberStatusLabel("Pending", null)).toBe("Pending");
    expect(memberStatusLabel("Pending", undefined)).toBe("Pending");
  });

  it("never renames a status that is not Pending", () => {
    // A granted free year is a MEMBERSHIP, and its stage is still "granted" on
    // the row — so a rule keyed on the stage alone would have relabelled an
    // active member. It is keyed on both.
    expect(memberStatusLabel("Active", "granted")).toBe("Active");
    expect(memberStatusLabel("Former member", "granted")).toBe("Former member");
    expect(memberStatusLabel("Non-member", null)).toBe("Non-member");
  });

  it("falls back to the status for a stage it does not know", () => {
    // A stage arriving from an older payload, or a typo in a hand-made request.
    // Answering with the raw token would put a snake_case string on a tag.
    expect(memberStatusLabel("Pending", "something_else")).toBe("Pending");
  });
});

describe("FREE_FIRST_YEAR_MONTHS", () => {
  // 🛑 THE TICK-BOX WRITES A NUMBER, and it has to be the number every render
  // site already reads as "year" — `introductoryPeriodLabel(12)` is what makes
  // /membership say "Free for your first year" rather than "12 months".
  it("is the twelve months the offer is named after", () => {
    expect(FREE_FIRST_YEAR_MONTHS).toBe(12);
    expect(tierRatesLine([{ name: "Student member", pricePennies: 3500, introductoryFreeMonths: FREE_FIRST_YEAR_MONTHS }])).toBe(
      "£35 Student member (first year free)",
    );
  });
});

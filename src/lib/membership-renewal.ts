/**
 * What a membership will do when its period ends: the one question the account
 * card, the onboarding card step and the renewal emails all have to agree on.
 *
 * 🛑 Asked of what will COLLECT, never of `renewal_type`. `renewal_type =
 * 'manual' AND cancel_at IS NULL` does not mean "auto-renewal is off": an
 * imported membership has no subscription and no card, so nothing was switched
 * on to switch off.
 *
 * Pure and client-safe, so `services/account.ts` and `services/membership.ts`
 * answer the question the same way.
 */

export type RenewalFacts = {
  /** The DISPLAYED status, not the raw column — `deriveStatus`'s answer, so a
   *  paid-through cancellation counts as Active exactly as the card shows it. */
  status: string;
  /**
   * The TIER bills at all (`tierIsBillable`), so a life membership and any other
   * granted tier is excluded.
   *
   * 🛑 Used instead of `renewalType`: a stored `renewal_type` says how the
   * membership was set up, `hasSubscription` says whether anything is charging.
   * Most imported memberships are `auto` with no card and no subscription (their
   * subscriptions stay in WordPress's Stripe account), and must still be asked
   * for a card.
   *
   * 🛑 The account card's Renewal row, its button, welcome step 2b and the manual
   * renewal email all say "Add a payment card". They ask this predicate, so keep
   * the words in step too.
   */
  billable: boolean;
  /** A granted free first year is in force (docs/membership-tiers.md decision 4). */
  inIntroductoryYear: boolean;
  hasCard: boolean;
  hasSubscription: boolean;
  /** Set when the member asked for the membership to stop at the period end. */
  cancelAt: Date | null;
  /** When the year they have paid for runs out. Null on an indefinite
   *  membership, which is never overdue. */
  currentPeriodEnd: Date | null;
};

/**
 * Nothing can renew this membership, and the member has not asked for that.
 *
 * Excludes a granted free year (no card by design; `freeYearAwaitsCard` is
 * their ask) and a `cancel_at` (a member who did switch it off, for whom
 * "Off, won't renew" is true).
 *
 * 🛑 A card on file does not settle it. Card capture writes `card_last4` before
 * it asks Stripe for the subscription, so a refused subscription leaves a card
 * with nothing collecting on it. `!hasSubscription` alone decides, and
 * `renewal_type` does not narrow it (see `billable`).
 */
export function awaitsCard(f: RenewalFacts): boolean {
  return f.status === "Active" && f.billable && !f.inIntroductoryYear && !f.hasSubscription && f.cancelAt == null;
}

/**
 * A member inside a granted free year, with nothing that will collect year two.
 *
 * Its own predicate rather than part of `awaitsCard`: the cut-over's step 2b
 * states the rate as owed now, and for this member it is owed NEXT year. The
 * free-year reminders send them to the account page, whose button reaches
 * `ownCardCaptureUrl`; the annual round's payment step (`wizardShapeFor`,
 * `showsPayment = tierIsBillable`) reaches it too.
 *
 * Excluded from `awaitsCard`: nothing is owed this year, so the finish step
 * must not hold them for a card.
 */
export function freeYearAwaitsCard(f: RenewalFacts): boolean {
  return f.status === "Active" && f.billable && f.inIntroductoryYear && !f.hasSubscription && f.cancelAt == null;
}

/**
 * The same member, past the end of the year they paid for, so what they owe is
 * money NOW, not a card for later.
 *
 * Card capture anchors a subscription on the renewal date, and an anchor must
 * be in the future. So they are offered a renewal instead (`startJoin`): one
 * Checkout takes the card and this year's fee and auto-renews a year from
 * today.
 *
 * 🛑 The window is wide. `deriveStatus` reads the membership as Active until the
 * nightly sweep lapses it, 30 days past the end date (`MEMBERSHIP_GRACE_DAYS`),
 * and the sweep does not run while Stripe is dormant.
 */
export function isOverdueRenewal(f: RenewalFacts, now: Date = new Date()): boolean {
  return awaitsCard(f) && f.currentPeriodEnd != null && f.currentPeriodEnd.getTime() <= now.getTime();
}

/** The three screens "Renew now" is pressed on (`JoinInput.returnTo`). */
export type RenewalScreen = "account" | "welcome-card" | "renew-card";

/**
 * Where a renewal lands once it is paid: the screen it was pressed on, in its
 * "renewal is paid" state.
 *
 * 🛑 ONE ANSWER FOR TWO ARRIVALS: Stripe's success URL for the renewal
 * (`startJoin`), and a "Renew now" pressed in a tab left open after the
 * renewal landed, which `startJoin` refuses as `already_member`. Both are a
 * member whose renewal is paid, so both see the same page.
 */
export function renewedLandingPath(from: RenewalScreen | undefined): string {
  if (from === "welcome-card") return "/welcome/step/card?cards=renewed";
  if (from === "renew-card") return "/renew/step/card?cards=renewed";
  return "/account?renewed=1";
}

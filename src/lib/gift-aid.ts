// Gift Aid: the arithmetic and the wording, in one pure place. The Society is a
// registered charity, and every rule here is load-bearing:
//
//  · GIFT AID CANNOT BE CLAIMED ON A TICKET, only on the added donation. A
//    booking is a purchase (the attendee gets a place in return), so HMRC will
//    not have it. That is why the donation and its declaration are their OWN
//    contribution line, not folded into the booking total (services/events.ts
//    books them separately and must keep doing so).
//  · THE DECLARATION IS NEVER PRE-TICKED: the donor is making a statement about
//    their own tax position, and they have to make it.
//  · DECLARED IS NOT CLAIMED. A declaration is what the donor told us; a claim is
//    what we filed with HMRC. Reporting that conflates them overstates income.
//
// Membership subscriptions are deliberately NOT here: Gift Aid on a
// subscription is claimable only where the member receives no significant
// benefit, and ours carries the journal, the magazine and member event rates.
// Not claimable until the treasurer says otherwise.

import { ORG_NAME } from "./org";
import { POSTCODE_RE, normalisePostcode } from "./work-locations";

/** The basic rate HMRC lets a charity reclaim: 25p for every £1 given. */
export const GIFT_AID_RATE = 0.25;

/**
 * What the charity reclaims on a gift, in pence. Rounded DOWN to the penny —
 * over-claiming is the error that matters, and a rounded-up figure printed to a
 * donor ("it becomes £6.26") is one HMRC would not pay.
 */
export function giftAidPennies(donationPennies: number): number {
  if (!Number.isFinite(donationPennies) || donationPennies <= 0) return 0;
  return Math.floor(donationPennies * GIFT_AID_RATE);
}

/** The gift plus what the charity reclaims — what the donation "becomes". */
export function withGiftAidPennies(donationPennies: number): number {
  return donationPennies + giftAidPennies(donationPennies);
}

/**
 * The amounts the segmented control offers, in pence. `null` is the free-entry
 * cell.
 *
 * TWO SETS. Someone adding a gift to a ticket is asked on the way past, so the
 * ask is small; someone on the Donate page went there to give, so it is bigger.
 *
 * NONE IS ONLY ON THE EVENT SET. Beside a ticket it is a real, pre-selected
 * option, so giving nothing is a choice rather than the state you get by not
 * engaging. On the Donate page a "None" cell that disables the Donate button
 * would offer to do nothing on the one page where doing nothing is leaving.
 *
 * The CONTROL is shared; only the numbers differ. The disclosure, the
 * arithmetic and the declaration come from this file either way.
 */
export const DONATION_TIERS_EVENT: readonly (number | null)[] = [0, 200, 500, 2000, null];
export const DONATION_TIERS_PAGE: readonly (number | null)[] = [1000, 2500, 5000, 10000, null];

/** Which cell the Donate page starts on. Must be a tier on DONATION_TIERS_PAGE
 *  or the page opens with nothing selected; gift-aid.test.ts holds that. */
export const DONATION_DEFAULT_PAGE_PENNIES = 2500;

/** Label for a tier cell. 0 is "None"; null is the free-entry cell. */
export function tierLabel(pennies: number | null): string {
  if (pennies === null) return "Other";
  if (pennies === 0) return "None";
  return `£${pennies / 100}`;
}

/**
 * A LADDER is the amounts plus what the odd cell says, because that differs by
 * context: beside a ticket the fifth cell is "Other", and on the Donate page it
 * is "Other amount" — which is precisely what makes that ladder too wide for one
 * row at 390px. Keeping the label with the tiers means the shape below is
 * derived from what the cells actually say, not from a flag someone sets.
 */
export type AmountLadder = { tiers: readonly (number | null)[]; otherLabel: string };

export const LADDER_EVENT: AmountLadder = { tiers: DONATION_TIERS_EVENT, otherLabel: "Other" };
export const LADDER_PAGE: AmountLadder = { tiers: DONATION_TIERS_PAGE, otherLabel: "Other amount" };

/** The labels a ladder puts on its cells, in order. */
export function ladderLabels(ladder: AmountLadder): string[] {
  return ladder.tiers.map((t) => (t === null ? ladder.otherLabel : tierLabel(t)));
}

/**
 * A SEGMENTED SET NEVER WRAPS (ds/components.html, design Rev B §10). It holds
 * one row while every label fits a 64px cell — which the booking panel's
 * `None · £2 · £5 · £20 · Other` does at 390px. When one doesn't, as with
 * `£10 · £25 · £50 · £100 · Other amount`, the same cells become a two-column
 * grid in the same order, 56px tall, odd one out full width. Never a select: the
 * amounts are what the page is asking for, and a menu hides the ask.
 *
 * Derived here rather than passed in by each form, so the two shapes are a
 * consequence of the labels and can't be set to disagree by hand. Six characters
 * is the honest fit for a 64px cell at the cell's 13px mono — "Other" (5) fits,
 * "Other amount" (12) doesn't, which is the distinction the rule turns on.
 */
export const LADDER_CELL_CHARS = 6;

export function ladderFitsOneRow(labels: readonly string[]): boolean {
  return labels.every((label) => label.length <= LADDER_CELL_CHARS);
}

/** £6.25, not £6.2 or £6.250 — money in words the donor can check. */
export function money(pennies: number): string {
  return `£${(pennies / 100).toFixed(2)}`;
}

/**
 * The Gift Aid offer, in money, computed from the chosen amount rather than read
 * off a table. The design is explicit that the label states the EFFECT first —
 * what the gift becomes — and the mechanism second.
 *
 * The ticket clause is said only beside a ticket: on the Donate page there is
 * none to claim on.
 *
 * Returns null for a gift of nothing: a member who gives nothing never sees the
 * Gift Aid block at all.
 */
export function giftAidCopy(
  donationPennies: number,
  { besideTicket = true }: { besideTicket?: boolean } = {},
): { label: string; explanation: string } | null {
  if (!Number.isFinite(donationPennies) || donationPennies <= 0) return null;
  const uplift = giftAidPennies(donationPennies);
  if (uplift <= 0) return null;
  return {
    label: `Add Gift Aid to your ${money(donationPennies)} donation and it becomes ${money(withGiftAidPennies(donationPennies))}`,
    explanation:
      `As a charity the Society reclaims 25p for every £1 you give, so this adds ${money(uplift)} at no cost to you. ` +
      (besideTicket ? "It doesn't change what you pay, and it can't be claimed on the ticket." : "It doesn't change what you pay."),
  };
}

/**
 * Every wording of the declaration a donor has agreed to, under the key stored
 * on their declaration (`gift_aid_declarations.wording_version`). A wording is
 * never edited once donors have agreed to it: a new wording is a new key, so a
 * stored declaration always names the words its donor read. `{amount}` is the
 * gift.
 *
 * HMRC requires the declaration to name the charity and the gift, say the donor
 * wants Gift Aid on it, and explain that a donor who pays too little tax owes
 * the difference.
 */
export const GIFT_AID_WORDINGS = {
  /** The first wording: the taxpayer statement alone, with HMRC's "in the
   *  current tax year" moved to the end of its clause. */
  "2026-08-03":
    "I am a UK taxpayer and understand that if I pay less Income Tax and/or Capital Gains Tax than the amount of " +
    "Gift Aid claimed on all my donations in this tax year it is my responsibility to pay any difference.",
  /** HMRC's model declaration for a single donation, word for word
   *  (Charity_GAD_Single_Donation.pdf on GOV.UK), with the charity named. */
  "2026-10-08":
    `I want to Gift Aid my donation of {amount} to the ${ORG_NAME}. ` +
    "I am a UK taxpayer and understand that if I pay less Income Tax and/or Capital Gains Tax in the current tax year " +
    "than the amount of Gift Aid claimed on all my donations it is my responsibility to pay any difference.",
} as const;

export type GiftAidWordingVersion = keyof typeof GIFT_AID_WORDINGS;

/** The wording every form shows and every new declaration records. */
export const GIFT_AID_WORDING_VERSION: GiftAidWordingVersion = "2026-10-08";

export function isGiftAidWordingVersion(v: unknown): v is GiftAidWordingVersion {
  return typeof v === "string" && Object.hasOwn(GIFT_AID_WORDINGS, v);
}

/** The declaration as the donor reads it, for this gift. */
export function giftAidDeclaration(donationPennies: number, version: GiftAidWordingVersion = GIFT_AID_WORDING_VERSION): string {
  return GIFT_AID_WORDINGS[version].replace("{amount}", money(donationPennies));
}

/**
 * What a donation form asks before a donor can declare. HMRC needs the donor's
 * full name and home address, at least a house name or number and a postcode.
 * A signed-in member whose address we hold is asked nothing; one with none on
 * file gives an address; anybody else gives a name too.
 */
export type GiftAidAsk = "nothing" | "address" | "name-and-address";

export type DeclarantDetails = { name?: string | null; address?: string | null; postcode?: string | null };

/**
 * Whether what the donor typed is enough to file a claim with, as `ask` needs
 * it. The postcode is not held to the UK format: an overseas UK taxpayer gives
 * their own.
 */
export function declarantDetailsComplete(ask: GiftAidAsk, d: DeclarantDetails): boolean {
  if (ask === "nothing") return true;
  if (ask === "name-and-address" && !d.name?.trim()) return false;
  return !!d.address?.trim() && !!d.postcode?.trim();
}

/** What a donor reads when a tick is refused for missing details: only what
 *  `ask` asked them for. */
export function giftAidDetailsMissing(ask: GiftAidAsk): string {
  return ask === "address" ? "To add Gift Aid, give your home address and postcode." : "To add Gift Aid, give your name, home address and postcode.";
}

/** A UK postcode in its usual shape ("sw1a1aa" → "SW1A 1AA"); anything else as typed. */
export function tidyDeclarantPostcode(raw: string): string {
  const t = normalisePostcode(raw);
  const compact = t.replace(/\s+/g, "");
  return POSTCODE_RE.test(compact) ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : t;
}

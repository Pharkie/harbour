import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { contributions, events, giftAidDeclarations, members } from "../db/schema/index.js";
import { assertCan, assertSection, type Actor } from "./authz.js";
import { can } from "../lib/capabilities.js";
import { toCsv } from "../lib/csv.js";
import { UUID_RE } from "../lib/ids.js";
import { fullDate, pounds } from "../lib/format.js";
import { createContributionCheckout, isStripeConfigured } from "./stripe.js";
import { donationFundLabel, MAX_DONATION_PENNIES, MIN_DONATION_PENNIES } from "../lib/donations.js";
import { contributionLabel, moneyKindOf, type MoneyKind } from "../lib/contributions.js";
import { nameOf } from "../lib/member-name.js";
import { amountEditable, outstandingRefund, paymentStatusLabel, refundStateOf, refundWhy, type RefundSettled, type RefundState } from "../lib/refund-state.js";
import { memberAtInstant } from "./membership-history.js";
import type { DeclarantDetails } from "../lib/gift-aid.js";
import type { DeclarationRecord } from "./gift-aid.js";
import { orgFileName } from "../lib/org.js";

// The money list: a view over `contributions`, ALL of them, with a kind filter
// (the donations-only view is one setting of it), and the public giving flow
// that writes the donation ones. The member record's Payments and Donations
// totals route here (design §128).
//
// Read-only/admin. The whole list is the `donations` section's (the
// superadmin and the Treasurer); the Sales report covers every contribution
// type under the same section. One person's payments, and each payment that
// is a member's, ask what that person's record asks of its own ledger
// (`paymentsByMemberForAdmin`): Payments and Donations to read. That is how
// the Membership secretary follows a record's totals here without the list.
//
// Fund and donor name (for non-members) live in the contribution metadata until
// per-type columns are formalised. Gift Aid is a declaration in its own table
// (services/gift-aid.ts), read here by a join.

type DonationMeta = { fund?: string; donorName?: string; donorEmail?: string; message?: string; wpEventTitle?: string };

export type ContributionRow = {
  id: string;
  date: string;
  /** ISO timestamp — the client sorts and groups by year off this, not the display string. */
  ts: string;
  amount: string;
  /** Raw pennies — the client sums filtered rows and exports CSV off this. */
  amountPennies: number;
  /** What was actually given back, or null. Carried to the client because the
   *  filter-aware total obeys the MONEY RULE (net of refunds), which a browser
   *  cannot apply without this figure. */
  refundedPennies: number | null;
  /** The `contribution_type` enum value, for the kind facet's predicate. */
  type: string;
  /** Its label — "Membership", "Event ticket". One vocabulary, in lib/. */
  typeLabel: string;
  /** Which group of the kind facet it falls in, or null for a type this build
   *  has no vocabulary for (which is then visible unfiltered and under no kind). */
  kind: MoneyKind | null;
  /** Whoever paid: the member's name, the donor name captured at guest checkout,
   *  or "Anonymous". */
  donor: string;
  /** Member email, or the donor email captured at guest-checkout. Powers search. */
  email: string | null;
  /** The person record the payment belongs to: a member's, a guest booker's, a
   *  signed-out donor's whose email matched one. NOT a claim of membership;
   *  `paidAsMember` is that. */
  memberId: string | null;
  /** Whether whoever paid was a MEMBER WHEN THEY PAID (`memberAtInstant`), or
   *  the payment is a membership's own. Then, not now: a donor who has lapsed
   *  since gave as a member, and last year's figures must not move. */
  paidAsMember: boolean;
  /** The event an event ticket was for, or null for anything else. */
  event: { id: string; title: string } | null;
  /** 🛑 NULL for anything that is not a donation. A fund is a property of a GIFT;
   *  defaulting a subscription to "General fund" would state a fact about every
   *  membership payment that nobody recorded. */
  fund: string | null;
  status: string;
  /** A refund owed, failed or unconfirmed (the row's note), else null. */
  refund: RefundState | null;
  /** What staff marked settled by hand, if they have (services/refund-settle.ts). */
  settled: RefundSettled | null;
  giftAid: boolean;
};

export type ContributionDetail = ContributionRow & {
  stripePaymentIntentId: string | null;
  message: string | null;
  /** A ticket bought on the old WordPress site for an event never brought
   *  into Harbour: the event's name as WordPress gave it (the payments
   *  import's `wpEventTitle`), else null. */
  oldSiteEvent: string | null;
  /** The Gift Aid declaration as declared, for a role that reads money; null
   *  for no declaration, or for a role that may only see that there is one. */
  declaration: DeclarationRecord | null;
  /** What the refund note is about, in pennies; null with no note. */
  refundOutstandingPennies: number | null;
  /** In a few words, why it is waiting, where Harbour knows. */
  refundWhy: string | null;
  /** The note never recorded its figure, so staff may say it. */
  refundAmountEditable: boolean;
  /** What Stripe has refunded beyond what the payment had left, if anything. */
  refundExcessPennies: number | null;
};

function toRow(r: {
  refundNote: string | null;
  id: string;
  type: string;
  amountPennies: number;
  refundAmountPennies: number | null;
  status: string;
  createdAt: Date;
  memberId: string | null;
  metadata: Record<string, unknown> | null;
  fullName: string | null;
  first: string | null;
  last: string | null;
  email: string | null;
  declarationId: string | null;
  paidAsMember: boolean;
  eventId: string | null;
  eventTitle: string | null;
}): ContributionRow {
  const meta = (r.metadata ?? {}) as DonationMeta;
  const donor = nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }) || meta.donorName || "Anonymous";
  return {
    id: r.id,
    date: fullDate(r.createdAt),
    ts: r.createdAt.toISOString(),
    amount: pounds(r.amountPennies),
    amountPennies: r.amountPennies,
    refundedPennies: r.refundAmountPennies,
    type: r.type,
    typeLabel: r.metadata?.recording === true ? "Recording" : contributionLabel(r.type),
    kind: moneyKindOf(r.type),
    donor,
    email: r.email ?? meta.donorEmail ?? null,
    memberId: r.memberId,
    paidAsMember: r.paidAsMember,
    event: r.eventId && r.eventTitle ? { id: r.eventId, title: r.eventTitle } : null,
    // Only a gift has a fund. See the field's note on ContributionRow.
    // The fund's label: the giving flow and the import store its key.
    fund: r.type === "donation" ? donationFundLabel(meta.fund ?? "general") : null,
    status: r.status,
    refund: refundStateOf(r.refundNote, r.status),
    settled: (r.metadata?.refundSettledByHand as RefundSettled | undefined) ?? null,
    // A declaration on file, the donor's or a guest's alike. Gift Aid cannot
    // attach to anything but a donation (services/gift-aid.ts refuses it, and the
    // schema says why), so this is false by construction for every other type.
    giftAid: r.type === "donation" && r.declarationId !== null,
  };
}


const selectContribution = {
  id: contributions.id,
  type: contributions.type,
  amountPennies: contributions.amountPennies,
  refundAmountPennies: contributions.refundAmountPennies,
  refundNote: contributions.refundNote,
  status: contributions.status,
  createdAt: contributions.createdAt,
  memberId: contributions.memberId,
  metadata: contributions.metadata,
  stripePaymentIntentId: contributions.stripePaymentIntentId,
  fullName: members.fullName,
  first: members.firstName,
  last: members.lastName,
  email: members.email,
  declarationId: giftAidDeclarations.id,
  // A membership payment is a member's by what it is: the period it opens can
  // be stamped a moment after the payment row.
  paidAsMember: sql<boolean>`(${contributions.type} = 'subscription' or ${memberAtInstant(contributions.memberId, contributions.createdAt)})`,
  eventId: events.id,
  eventTitle: events.title,
};

/** One declaration at most per contribution (a unique index), so this join
 *  never multiplies a row. */
const declarationJoin = eq(giftAidDeclarations.contributionId, contributions.id);

/** A ticket's event, held in its metadata (`bookEvent`). Compared as text, so
 *  a metadata value that is not a uuid matches nothing rather than failing the
 *  cast for the whole list. Tickets only: a gift made with a booking carries
 *  the event too, but it went to a fund, and the fund is what the row names. */
const eventJoin = and(eq(contributions.type, "event_ticket"), sql`${events.id}::text = ${contributions.metadata}->>'eventId'`);

// ── Public giving (Stripe Checkout) ──────────────────────────────────────────

export type DonationCheckoutResult =
  | { ok: true; checkoutUrl: string }
  /** 🛑 `payment_unavailable` IS NOT `not_configured`; they say opposite things
   *  to a donor. `not_configured` is the Society having no keys, which the give
   *  control states before the click and trying again will not change;
   *  `payment_unavailable` is a live Stripe declining to open a Checkout
   *  Session, where trying again in a few minutes is right. Same split as
   *  `payments_not_live` / `payment_unavailable` on the join. */
  | { ok: false; reason: "not_configured" | "invalid_amount" | "payment_unavailable" | "gift_aid_incomplete" };

/**
 * UNDO A GIFT WHOSE PAYMENT COULD NEVER BE STARTED.
 *
 * 🛑 A PHANTOM GIFT IS WORSE THAN A REFUSAL. `createContributionCheckout`
 * builds the Session FROM the contribution row, so the row exists before
 * Stripe is asked; left `pending` after a refusal, it would show on the
 * donor's dashboard and the office's money list as a gift nobody made.
 *
 * Deleted rather than marked `failed`, as `releaseUnpaidBooking` does: it
 * existed for one HTTP request, no money moved and no receipt went out, so the
 * honest record is none, plus the audit line below that makes outages
 * countable.
 *
 * 🛑 AND THE GIFT AID DECLARATION GOES WITH IT. It is written before Checkout
 * (see the caller), and `gift_aid_declarations.contribution_id` is ON DELETE
 * CASCADE. A declaration for a donation nobody made must never be filed with
 * HMRC.
 */
async function releaseUnpaidDonation(actor: Actor, contributionId: string, amountPennies: number, fund: string, stripeReason: string): Promise<void> {
  await db.delete(contributions).where(eq(contributions.id, contributionId));
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "donation.payment_unavailable",
    // A signed-out donor has no record to point at, and none is made for them.
    subjectId: actor?.id ?? null,
    subjectLabel: donationFundLabel(fund),
    // The fund, the amount and Stripe's own word. No name and no email: the
    // entry's job is to make an outage countable, not to file the person who
    // was refused. Same rule as the join's and the booking's verbs.
    detail: { fund, amountPennies, reason: stripeReason },
  });
}



/**
 * Start a one-off donation: record a pending `donation` contribution and return
 * a Stripe Checkout URL. Open to guests and members alike — `memberId` is set
 * when signed in, so the gift shows on their record. Dormant-safe: with no
 * Stripe keys it returns `not_configured` and the page shows the honest
 * "online giving coming soon" fallback. The webhook settles the contribution on
 * payment (no content to grant, so no success-claim step needed).
 */
export async function createDonationCheckout(
  actor: Actor,
  input: { amountPennies: number; fund?: string; giftAid?: boolean; declarant?: DeclarantDetails },
  urls: { successUrl: string; cancelUrl: string },
): Promise<DonationCheckoutResult> {
  const amount = Math.round(input.amountPennies);
  if (!Number.isFinite(amount) || amount < MIN_DONATION_PENNIES || amount > MAX_DONATION_PENNIES) {
    return { ok: false, reason: "invalid_amount" };
  }
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  // A tick with no name or home address to claim with is refused before anything
  // is written, so it can never become a gift with its declaration dropped. The
  // form asks for exactly what this asks (`giftAidAskFor`).
  const giftAid = await import("./gift-aid.js");
  const declaring = input.giftAid === true && (await giftAid.giftAidEnabled());
  if (declaring && !(await giftAid.declarantDetailsReady(actor, input.declarant ?? {}))) {
    return { ok: false, reason: "gift_aid_incomplete" };
  }
  const metadata: DonationMeta = { fund: input.fund ?? "bursary" };
  const [contribution] = await db
    .insert(contributions)
    .values({ memberId: actor?.id ?? null, type: "donation", amountPennies: amount, status: "pending", metadata })
    .returning();
  // The declaration attaches to THIS donation contribution, before Checkout, so
  // it exists whether or not the donor completes payment; giftAidTotals counts
  // only settled ones, so an abandoned checkout never reaches a claim. A
  // signed-out donor's names the person the gift is linked to on settlement.
  if (declaring) {
    const declared = await giftAid.declareGiftAid(contribution!.id, actor, input.declarant ?? {}).catch(() => null);
    if (!declared?.ok) console.warn("[gift-aid] declaration not recorded for donation", contribution!.id, declared && "reason" in declared ? declared.reason : "threw");
  }
  const checkout = await createContributionCheckout(contribution!.id, { successUrl: urls.successUrl, cancelUrl: urls.cancelUrl, customerEmail: null });
  // 🛑 EVERY REFUSAL RELEASES THE ROW: Stripe declining is the failure that
  // actually happens, and the `pending` row and its Gift Aid declaration must
  // not outlive it.
  if (!checkout.ok) {
    await releaseUnpaidDonation(actor, contribution!.id, amount, metadata.fund!, checkout.reason);
    return { ok: false, reason: "payment_unavailable" };
  }
  return { ok: true, checkoutUrl: checkout.url };
}

/**
 * Every payment, newest first — the money list's rows. Admin only.
 *
 * All of them, unfiltered by type: the KIND facet is applied in the browser,
 * over the same rows that feed the facet counts, so a count and its rows can
 * never come from two different queries and disagree. Same pattern the People
 * and Events lists already use.
 */
export async function listContributions(actor: Actor): Promise<ContributionRow[]> {
  assertSection(actor, "donations", "read");
  const rows = await db
    .select(selectContribution)
    .from(contributions)
    .leftJoin(members, eq(members.id, contributions.memberId))
    .leftJoin(giftAidDeclarations, declarationJoin)
    .leftJoin(events, eventJoin)
    .orderBy(desc(contributions.createdAt));
  return rows.map(toRow);
}

/**
 * One person's payments, newest first: the money list arrived at from their
 * record's Payments or Donations total. Asks what the record's own ledger asks,
 * not the section, so a role that reads a person's money on their record (the
 * Membership secretary) follows the total here and sees that person's rows and
 * nobody else's.
 */
export async function listContributionsForPerson(actor: Actor, memberId: string): Promise<ContributionRow[]> {
  assertCan(actor, "person.payments", "read");
  assertCan(actor, "person.donations", "read");
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db
    .select(selectContribution)
    .from(contributions)
    .leftJoin(members, eq(members.id, contributions.memberId))
    .leftJoin(giftAidDeclarations, declarationJoin)
    .leftJoin(events, eventJoin)
    .where(eq(contributions.memberId, memberId))
    .orderBy(desc(contributions.createdAt));
  return rows.map(toRow);
}

/**
 * The money list as a CSV: the rows on screen, in the order shown, which is
 * the file the Treasurer hands to finance.
 *
 * Built HERE, not in the browser, for the reason the people export is
 * (services/exports.ts): names and emails leave Harbour in it, so the file and
 * its Activity line are one operation, and the cells go through the shared
 * writer that neutralises a name typed as a formula. Same gate as the list.
 */
export async function exportPayments(actor: Actor, ids: readonly string[]): Promise<{ filename: string; csv: string; count: number }> {
  assertSection(actor, "donations", "read");
  const wanted = [...new Set(ids.filter((id) => UUID_RE.test(id)))];
  const found = wanted.length
    ? await db
        .select(selectContribution)
        .from(contributions)
        .leftJoin(members, eq(members.id, contributions.memberId))
        .leftJoin(giftAidDeclarations, declarationJoin)
        .leftJoin(events, eventJoin)
        .where(inArray(contributions.id, wanted))
    : [];
  const byId = new Map(found.map(toRow).map((r) => [r.id, r]));
  const rows = wanted.map((id) => byId.get(id)).filter((r): r is ContributionRow => r !== undefined);
  const csv = toCsv(
    ["Date", "Paid by", "Email", "Member", "Kind", "What", "Event", "Fund", "Amount", "Refunded", "Status", "Gift Aid"],
    rows.map((d) => [
      d.date,
      d.donor,
      d.email,
      d.paidAsMember == null ? "" : d.paidAsMember ? "Member" : "Non-member",
      d.kind,
      d.typeLabel,
      d.event?.title ?? "",
      d.fund,
      d.amount,
      // The refund belongs in the file or the column of amounts does not add
      // up to the total printed above the list.
      d.refundedPennies == null ? "" : pounds(d.refundedPennies),
      paymentStatusLabel(d.status, d.refund),
      d.giftAid ? "Yes" : "No",
    ]),
  );
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "export.payments", detail: { rows: rows.length, requested: ids.length } });
  return { filename: orgFileName("payments.csv"), csv, count: rows.length };
}

/**
 * One payment's record. ANY type, not only donations: the money list lists
 * every kind, so every row it draws has to open.
 *
 * A member's payment asks what their record's ledger asks (Payments and
 * Donations to read), so it opens from one person's list too; a payment with
 * no member (a guest's) is only on the whole list, and asks the section.
 */
export async function getContribution(actor: Actor, id: string): Promise<ContributionDetail | null> {
  assertCan(actor, "person.payments", "read");
  assertCan(actor, "person.donations", "read");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [r] = await db
    .select(selectContribution)
    .from(contributions)
    .leftJoin(members, eq(members.id, contributions.memberId))
    .leftJoin(giftAidDeclarations, declarationJoin)
    .leftJoin(events, eventJoin)
    .where(eq(contributions.id, id))
    .limit(1);
  if (!r) return null;
  if (!r.memberId) assertSection(actor, "donations", "read");
  const meta = (r.metadata ?? {}) as DonationMeta;
  // The declaration's name and home address are the money capability's, as the
  // Gift Aid report is; a role that reads this payment without it sees only the
  // flag on the row.
  const { declarationOn } = await import("./gift-aid.js");
  const declared = r.declarationId && can(actor, "money", "read") ? await declarationOn(actor, r.id) : null;
  const row = toRow(r);
  const due = row.refund && outstandingRefund(r, row.refund);
  const oldSiteEvent = r.type === "event_ticket" && !row.event ? (meta.wpEventTitle ?? null) : null;
  return { ...row, stripePaymentIntentId: r.stripePaymentIntentId, message: meta.message ?? null, oldSiteEvent, declaration: declared, refundOutstandingPennies: due ? due.owed + due.claimed : null, refundWhy: refundWhy(r.refundNote, r.status, r.metadata), refundAmountEditable: !!row.refund && amountEditable(r, row.refund), refundExcessPennies: typeof r.metadata?.refundExcess === "number" ? r.metadata.refundExcess : null };
}

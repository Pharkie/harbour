import { check, date, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { members } from "./members.js";

/**
 * Every payment flows through `contributions` — subscription renewals, single
 * article/issue purchases (journal is folded in, D4 = option 3), event tickets,
 * and donations. Naming and shape informed by CiviCRM's contribution model.
 */

export const contributionType = pgEnum("contribution_type", [
  "subscription",
  "article_purchase",
  "issue_purchase",
  "event_ticket",
  "donation",
  "registration_fee",
]);

/** Where the money actually came from. Explicit, so an office-recorded payment
 *  never needs an invented Stripe payment-intent id to look settled: that would
 *  put fake references in the reporting ledger AND slip past the refund path's
 *  `!paymentIntentId` guard, which would then try to refund a payment Stripe has
 *  never heard of. */
export const contributionSource = pgEnum("contribution_source", ["stripe", "manual"]);

export const contributionStatus = pgEnum("contribution_status", [
  "pending",
  "succeeded",
  "failed",
  "refunded",
]);

export const contributions = pgTable("contributions", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Nullable: non-members can buy single articles / event tickets / donate. */
  memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  type: contributionType("type").notNull(),
  amountPennies: integer("amount_pennies").notNull(),
  currency: text("currency").notNull().default("gbp"),
  status: contributionStatus("status").notNull().default("pending"),
  source: contributionSource("source").notNull().default("stripe"),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeInvoiceId: text("stripe_invoice_id"),
  /** Refund audit (set when a cancellation refunds this payment). `refundedAt` is
   *  also the once-only GUARD: refunds are irreversible, so the refund path claims
   *  this column with a conditional UPDATE before calling Stripe, and sends an
   *  idempotency key so a racing retry still can't take money twice. */
  refundedAt: timestamp("refunded_at", { withTimezone: true }),
  refundAmountPennies: integer("refund_amount_pennies"),
  stripeRefundId: text("stripe_refund_id"),
  /** Why a refund needs a human: owed (Stripe dormant, or a payment the office
   *  took) or failed (Stripe refused). Sales lists every `succeeded` row that
   *  has one, so nothing else is written here; why a refund was made is on its
   *  audit entry. */
  refundNote: text("refund_note"),
  /** Links to what was bought (e.g. { articleId } / { eventId }) until per-type FKs are formalised. */
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** When the payment settled (a trigger stamps it as the status becomes
   *  `succeeded`); null on rows that settled before it existed, which read as
   *  `createdAt`. Gift Aid cuts off on it. */
  settledAt: timestamp("settled_at", { withTimezone: true }),
}, (t) => [
  index("contributions_member_idx").on(t.memberId),
  // One membership payment per paid Stripe invoice (`recordMembershipPayment`,
  // services/stripe.ts). Subscription rows only: a booking's ticket and its gift
  // are two rows of one payment and may share an invoice.
  uniqueIndex("contributions_subscription_invoice_idx").on(t.stripeInvoiceId).where(sql`${t.type} = 'subscription' and ${t.stripeInvoiceId} is not null`),
]);

/**
 * A Gift Aid declaration, against ONE contribution.
 *
 * Gift Aid cannot be claimed on an event ticket — the attendee receives a place
 * in return, so it is a purchase and not a gift. It can only be claimed on the
 * donation added alongside, which is why booking writes the ticket and the
 * donation as separate contributions and why this table points at one of them.
 * services/gift-aid.ts refuses anything that isn't type `donation`.
 *
 * DECLARED IS NOT CLAIMED. `declaredAt` is what the donor told us; `claimId`
 * names the claim we filed with HMRC that covered it (`giftAidClaims`), and is
 * null until then. Reporting that conflates the two overstates income.
 *
 * The name and address are stored AS DECLARED rather than read from the member
 * record at claim time — otherwise a claim filed years later would carry whatever
 * the address had become, not what the donor confirmed on the day.
 */
export const giftAidDeclarations = pgTable("gift_aid_declarations", {
  id: uuid("id").primaryKey().defaultRandom(),
  contributionId: uuid("contribution_id")
    .notNull()
    .references(() => contributions.id, { onDelete: "cascade" }),
  /** Null for a donor with no account — a non-member can give and declare. */
  memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  declaredAt: timestamp("declared_at", { withTimezone: true }).notNull().defaultNow(),
  declarantName: text("declarant_name").notNull(),
  declarantAddress: text("declarant_address").notNull(),
  declarantPostcode: text("declarant_postcode"),
  /** The wording the donor agreed to: a key of GIFT_AID_WORDINGS
   *  (lib/gift-aid.ts). The default names the first wording, which is what the
   *  rows written before this column existed agreed to; new rows always set it. */
  wordingVersion: text("wording_version").notNull().default("2026-08-03"),
  /** The claim filed with HMRC that covered this declaration. Null until the
   *  claim is filed, and again if that claim is removed. */
  claimId: uuid("claim_id").references((): AnyPgColumn => giftAidClaims.id, { onDelete: "set null" }),
  /** What the claim carried for this gift, as filed (the schedule's amount).
   *  Set with `claimId` and cleared with it; a refund after filing leaves it,
   *  so what was over-claimed is this less what the gift is now worth. */
  claimedPennies: integer("claimed_pennies"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("gift_aid_declarations_contribution_idx").on(t.contributionId), index("gift_aid_declarations_claim_idx").on(t.claimId)]);

/**
 * A Gift Aid claim the Society has filed with HMRC: the donations it covered
 * are the declarations whose `claimId` names it.
 *
 * The count and value are as FILED. A refund made after filing changes what a
 * donation is worth to the next claim, never what this one carried.
 */
export const giftAidClaims = pgTable("gift_aid_claims", {
  id: uuid("id").primaryKey().defaultRandom(),
  filedOn: date("filed_on").notNull(),
  /** The last day of donations the claim covers, as the Treasurer chose it. */
  coversUpTo: date("covers_up_to").notNull(),
  hmrcReference: text("hmrc_reference"),
  donationCount: integer("donation_count").notNull(),
  amountPennies: integer("amount_pennies").notNull(),
  /** The downloaded schedule it was recorded against (`giftAidSchedules.code`). */
  scheduleCode: text("schedule_code"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("gift_aid_claims_covers_filed", sql`${t.coversUpTo} <= ${t.filedOn}`)]);

/**
 * A donations schedule as it was downloaded for HMRC: the gifts it carried and
 * what each carried, kept so the claim is recorded as the schedule was filed
 * even if a gift is refunded in between. `code` names it (it is in the file's
 * name); a schedule is recorded once, by the claim `claimId` names.
 */
export const giftAidSchedules = pgTable("gift_aid_schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  coversUpTo: date("covers_up_to").notNull(),
  donationCount: integer("donation_count").notNull(),
  amountPennies: integer("amount_pennies").notNull(),
  claimId: uuid("claim_id").references((): AnyPgColumn => giftAidClaims.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const giftAidScheduleItems = pgTable("gift_aid_schedule_items", {
  scheduleId: uuid("schedule_id").notNull().references(() => giftAidSchedules.id, { onDelete: "cascade" }),
  declarationId: uuid("declaration_id").notNull().references(() => giftAidDeclarations.id, { onDelete: "cascade" }),
  pennies: integer("pennies").notNull(),
}, (t) => [primaryKey({ columns: [t.scheduleId, t.declarationId] })]);

/** A dispute covers a Stripe payment, including any companion gift. */
export const paymentDisputes = pgTable(
  "payment_disputes",
  {
    disputeId: text("dispute_id").primaryKey(),
    paymentIntentId: text("payment_intent_id").notNull(),
    amountPennies: integer("amount_pennies").notNull(),
    outcome: text("outcome").$type<"open" | "won" | "lost" | "awaiting_payment">().notNull(),
  },
  (t) => [index("payment_disputes_intent_idx").on(t.paymentIntentId)],
);

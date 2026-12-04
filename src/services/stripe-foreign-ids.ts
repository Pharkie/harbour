import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, memberships } from "../db/schema/index.js";
import { getStripe, isStripeConfigured } from "./stripe.js";

/**
 * Stripe ids on member records that the key in hand does not hold, forgotten.
 *
 * Until cut-over the beta runs a sandbox key, so every customer, subscription
 * and membership Checkout Session a member row names was made in the sandbox.
 * The live key has never heard of any of them: the Billing Portal dead-ends on
 * the customer, card capture is never offered (the member already "has" a
 * customer), and a sandbox subscription never collects while the account says
 * the membership renews, so it lapses in silence. The member re-import keeps
 * such rows (`isHarbourNative`, scripts/migrate/import-wp-members-write.ts),
 * so nothing else would clear them.
 *
 * `bun run stripe:setup` runs this (docs/cut-over.md §5). Each id is asked of
 * the key; one Stripe answers `resource_missing` for is cleared, and with a
 * subscription go the card and payment state it carried. An id the key holds is
 * left alone, so a run after go-live changes nothing. An id Stripe could not be
 * asked about is reported and left for the next run.
 *
 * 🛑 ONLY UNDER A LIVE KEY. A sandbox is an account of its own, so a test key
 * answers `resource_missing` for every LIVE id exactly as the live key does for
 * a sandbox one. Run with a test key against records holding live ids (the
 * database after go-live, a key put back by mistake) it would clear every
 * member's customer, subscription and card while Stripe went on charging them.
 * So a test key asks nothing and writes nothing (`testKey`). `livemode` is
 * Stripe's own answer about the key, never its prefix.
 *
 * The tiers' Products and Prices are `syncBillableTiers`'s, which makes them
 * afresh for a new key. Ledger rows (`contributions`) keep their payment ids as
 * the record of what happened.
 */

export type StripeIdKind = "customer" | "subscription" | "checkout";
export type MemberStripeId = { memberId: string; who: string; kind: StripeIdKind; id: string };
export type ForeignIdsOutcome = {
  /** A test key: nothing was asked or changed. */
  testKey?: boolean;
  /** Ids the key holds, left alone. */
  held: number;
  /** Ids the key does not hold, now cleared. */
  forgotten: MemberStripeId[];
  /** Ids Stripe could not be asked about, left as they were. */
  unchecked: (MemberStripeId & { error: string })[];
};

/** The three reads this makes, so the real client and a test's fake both fit. */
export type MemberStripeClient = {
  customers: { retrieve(id: string): Promise<{ id: string; deleted?: boolean }> };
  subscriptions: { retrieve(id: string): Promise<unknown> };
  checkout: { sessions: { retrieve(id: string): Promise<unknown> } };
};

/** What a membership holds because of its subscription and the card behind it. */
const SUBSCRIPTION_STATE = {
  stripeSubscriptionId: null,
  cardBrand: null,
  cardLast4: null,
  cardExpMonth: null,
  cardExpYear: null,
  paymentFailedAt: null,
  paymentActionRequiredAt: null,
  paymentActionInvoiceId: null,
  paymentActionUrl: null,
} as const;

/** Stripe's own code for "No such customer" and the like, never the message. */
const isMissing = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "resource_missing";

/** Enough concurrent reads to be quick over several hundred members, few enough
 *  to stay well inside a sandbox's rate limit. */
const ASK_AT_ONCE = 8;

export async function forgetForeignStripeIds(opts: { livemode: boolean; client?: MemberStripeClient }): Promise<ForeignIdsOutcome> {
  const outcome: ForeignIdsOutcome = { held: 0, forgotten: [], unchecked: [] };
  if (!opts.livemode) return { ...outcome, testKey: true };
  if (!opts.client && !isStripeConfigured()) return outcome;
  const client = opts.client ?? (getStripe() as unknown as MemberStripeClient);

  const people = await db
    .select({ id: members.id, firstName: members.firstName, lastName: members.lastName, customer: members.stripeCustomerId, checkout: members.membershipCheckoutSessionId })
    .from(members)
    .where(or(isNotNull(members.stripeCustomerId), isNotNull(members.membershipCheckoutSessionId)));
  const subscribed = await db
    .select({ id: memberships.id, memberId: memberships.memberId, firstName: members.firstName, lastName: members.lastName, subscription: memberships.stripeSubscriptionId })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(isNotNull(memberships.stripeSubscriptionId));

  const name = (p: { firstName: string | null; lastName: string | null }, id: string) => [p.firstName, p.lastName].filter(Boolean).join(" ") || id;
  type Ask = MemberStripeId & { membershipId?: string };
  const asks: Ask[] = [
    ...people.flatMap((p) => [
      ...(p.customer ? [{ memberId: p.id, who: name(p, p.id), kind: "customer" as const, id: p.customer }] : []),
      ...(p.checkout ? [{ memberId: p.id, who: name(p, p.id), kind: "checkout" as const, id: p.checkout }] : []),
    ]),
    ...subscribed.map((s) => ({ memberId: s.memberId, who: name(s, s.memberId), kind: "subscription" as const, id: s.subscription!, membershipId: s.id })),
  ];

  const foreign: Ask[] = [];
  let next = 0;
  const worker = async () => {
    while (next < asks.length) {
      const ask = asks[next++]!;
      try {
        if (ask.kind === "customer") {
          // A customer deleted in the Dashboard still retrieves, as a stub.
          if ((await client.customers.retrieve(ask.id)).deleted) foreign.push(ask);
          else outcome.held += 1;
        } else {
          await (ask.kind === "subscription" ? client.subscriptions.retrieve(ask.id) : client.checkout.sessions.retrieve(ask.id));
          outcome.held += 1;
        }
      } catch (err) {
        if (isMissing(err)) foreign.push(ask);
        else outcome.unchecked.push({ memberId: ask.memberId, who: ask.who, kind: ask.kind, id: ask.id, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ASK_AT_ONCE, asks.length) }, worker));

  const now = new Date();
  await db.transaction(async (tx) => {
    for (const f of foreign) {
      // Each update names the id it was asked about, so a row that changed
      // while Stripe was being asked is left as it now is.
      if (f.kind === "customer") {
        await tx.update(members).set({ stripeCustomerId: null, updatedAt: now }).where(and(eq(members.id, f.memberId), eq(members.stripeCustomerId, f.id)));
        // The card on a membership with no subscription was saved on this customer.
        await tx
          .update(memberships)
          .set({ ...SUBSCRIPTION_STATE, updatedAt: now })
          .where(and(eq(memberships.memberId, f.memberId), isNull(memberships.stripeSubscriptionId), or(isNotNull(memberships.cardLast4), isNotNull(memberships.cardBrand))));
      } else if (f.kind === "checkout") {
        await tx.update(members).set({ membershipCheckoutSessionId: null, updatedAt: now }).where(and(eq(members.id, f.memberId), eq(members.membershipCheckoutSessionId, f.id)));
      } else {
        await tx
          .update(memberships)
          .set({ ...SUBSCRIPTION_STATE, updatedAt: now })
          .where(and(eq(memberships.id, f.membershipId!), eq(memberships.stripeSubscriptionId, f.id)));
      }
    }
  });
  outcome.forgotten = foreign.map(({ memberId, who, kind, id }) => ({ memberId, who, kind, id }));
  return outcome;
}

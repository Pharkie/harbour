import { bookableBy, type PricedTier } from "./event-price.js";
import { saleOver } from "./event-tiers.js";
import { dayMonthKey } from "./format.js";

// What a screen SAYS about a ticket type's end. When the end falls, and
// whether it has, are decided in lib/event-tiers.ts; this file only words
// them, for the public booking panel and the admin's Tickets tab.
//
// 🛑 ONLY REAL DATES. The line is the type's own closing day, read off the
// record and shown only while that type is still on sale: no countdown, no
// "hurry", nothing that is not a date somebody set.

type NamedTier = PricedTier & { label: string };

/**
 * The top line encouraging a booking: "Early bird ends 1 October", naming the
 * soonest-ending type THIS reader can still book, or null when none has an end.
 *
 * The reader's own, because a member told "Early bird ends 1 October" about a
 * public rate they are not sold would be chasing a price that is not theirs.
 * And not a concession for a member, for the reason `quotedTiers` gives in
 * lib/event-price.ts: a reduced rate is there to be chosen by whoever needs it,
 * not advertised to everyone.
 *
 * `today` is `londonDayKey(now)`. The type's label, not a stock "Early rate",
 * because an event may run several: "Super early bird", then "Early bird".
 */
export function earlyRateNudge(tiers: readonly NamedTier[], isMember: boolean, today: string): string | null {
  const bookable = bookableBy(tiers, isMember, today);
  const soonest = tiers
    .filter((t): t is NamedTier & { onSaleUntil: string } => t.onSaleUntil != null && bookable(t) && !(isMember && t.concession))
    .sort((a, b) => a.onSaleUntil.localeCompare(b.onSaleUntil))[0];
  return soonest ? `${soonest.label} ends ${dayMonthKey(soonest.onSaleUntil)}` : null;
}

/** The Tickets tab's word beside a type with an end: "Until 1 Oct", then
 *  "Ended" once its last day has gone. Null for a type with no end. */
export function saleEndTag(t: { onSaleUntil?: string | null }, today: string): string | null {
  if (t.onSaleUntil == null) return null;
  return saleOver(t, today) ? "Ended" : `Until ${dayMonthKey(t.onSaleUntil, "short")}`;
}

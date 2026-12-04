// How an erasure request reached the Society (design Rev B §41). A fixed list
// rather than free text so the office can report how requests arrive, which a
// column holding "email", "e-mail" and "via her solicitor" cannot answer.
//
// Pure and client-safe: the service validates against this list and the admin
// form renders its options from the same rows, so the two cannot drift.

import { stripeCollects } from "./member-status.js";
import { tierNeverExpires } from "./membership-tiers.js";

export type ArrivalRoute = "email" | "letter" | "telephone" | "in_person" | "third_party";

export const ARRIVAL_ROUTES: { value: ArrivalRoute; label: string }[] = [
  { value: "email", label: "Email" },
  { value: "letter", label: "Letter" },
  { value: "telephone", label: "Telephone" },
  { value: "in_person", label: "In person" },
  // One option, not two. A solicitor and a family member raise the same
  // practical question — is the person making this request the person whose data
  // it is — and splitting them would imply the office treats them differently
  // when what it actually does is check authority in both cases.
  { value: "third_party", label: "Through a solicitor or family member" },
];

const BY_VALUE = new Map(ARRIVAL_ROUTES.map((r) => [r.value, r.label]));

export const isArrivalRoute = (v: unknown): v is ArrivalRoute => typeof v === "string" && BY_VALUE.has(v as ArrivalRoute);

/**
 * Whether a live membership is SET TO END, so the auto-archive will file the
 * record of an open erasure request away after it does (services/auto-archive.ts).
 * Only then may the request's line promise that archive: a membership that
 * renews by card, or a tier that never expires, never lapses into what the job
 * reads, so those keep the staff-action line. A cancelled row with a date ends
 * on that date whatever its tier.
 */
export function membershipSetToEnd(m: {
  status: string | null;
  renewalType: string | null;
  stripeSubscriptionId: string | null;
  cancelAt: Date | null;
  currentPeriodEnd: Date | null;
  pricePennies: number | null | undefined;
}): boolean {
  // Cancelled with a date: the auto-archive files it away after that date,
  // whatever the tier, so this comes before the never-expiring check.
  if (m.status === "cancelled" && (m.cancelAt ?? m.currentPeriodEnd) != null) return true;
  if (tierNeverExpires(m.pricePennies)) return false;
  // Renews by card only while Stripe collects: `auto` alone is not enough, as
  // the WordPress import writes `auto` with no subscription, and those lapse.
  if (stripeCollects(m)) return false;
  return (m.cancelAt ?? m.currentPeriodEnd) != null;
}

/**
 * What logging an erasure request does to a record the archive refuses
 * (`erasureArchiveOutlook` in services/erasure-requests.ts): "ending", the
 * auto-archive files it away after the membership ends; "live", staff archive
 * it once it has ended (it renews by card, never expires, or the record holds
 * a staff role, which the job never archives); "pending", they are still
 * joining. Null: none of these, so logging archives it at once.
 */
export type ErasureArchiveOutlook = "ending" | "live" | "pending" | null;

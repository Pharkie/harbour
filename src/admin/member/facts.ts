import { fullDate, fullDayKey } from "../../lib/format";
import { paidToKey } from "../../lib/member-admin";
import { tierNameForSlug, type AdminMemberFull, type Member, type MembershipTierOption } from "../data";

/** The membership facts the Membership tab and the glance panel both state,
 *  derived once so the two cannot word one fact two ways. */
export function membershipFacts(full: AdminMemberFull | null, member: Member, tiers: MembershipTierOption[], renewalKnown: boolean) {
  const tierLabel = full?.tierSlug ? tierNameForSlug(tiers, full.tierSlug) : null;
  /** "Paid to" is the END of the paid period, which is the day BEFORE the
   *  renewal falls due. Derived from the renewal date rather than stored, so the
   *  two can never disagree — and shown in the same format as every other date
   *  on the record, because an ISO string beside a formatted one reads as two
   *  different kinds of fact. `paidToKey`: Turn off auto-renewal's dialog and
   *  email give the same day. */
  const paidToDay = paidToKey(full?.renewalDate);
  const paidTo = paidToDay ? fullDayKey(paidToDay) : null;
  const renewsOn = (() => {
    if (!full?.renewalDate) return null;
    const d = new Date(`${full.renewalDate}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? full.renewalDate : fullDate(d);
  })();
  /** How the renewal will happen, in the Membership tab's words and the glance
   *  panel's shorter ones. Null where the record cannot say (`renewalKnown`). */
  const renewsHow = full?.renewalNeedsConfirmation
    ? { long: "waiting for the member to confirm it with their bank", short: "awaiting confirmation" }
    : member.ends
      ? { long: "auto-renewal off", short: "won't renew" }
      : !renewalKnown
        ? null
        : member.renewal === "Auto"
          ? { long: "auto-renewing", short: "auto" }
          : { long: "manual, no card on file", short: "manual" };
  return { tierLabel, paidTo, renewsOn, renewsHow };
}

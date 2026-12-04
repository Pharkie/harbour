import { deriveStatus } from "../../lib/member-status";
import { accreditationChoice, tierOptionForSlug, type Accreditation, type AdminMemberFull, type Member, type MembershipTierOption } from "../data";

/**
 * The person the record draws, from the People-list row and the record itself.
 *
 * Prefer the prefetched People-list row; fall back to the independently-fetched
 * record so a member NOT in the (membership-scoped) list — e.g. a UKCP registrant
 * with no active membership, opened from the renewals queue — still opens here
 * instead of bouncing to the list.
 */
export function recordMember(listRow: Member | undefined, full: AdminMemberFull | null, tiers: MembershipTierOption[]): Member | null {
  return (
    // The list row was fetched when the People list loaded, so it goes stale the
    // moment this page edits the record. Identity fields come from the record we
    // just re-read; the rest still comes from the list row, which carries
    // membership detail the record fetch doesn't.
    // `ends` too: the record's Turn off auto-renewal changes it, and the
    // Renews row must read "Ends" the moment it has.
    (listRow && full ? { ...listRow, name: full.name, first: full.first, last: full.last, email: full.email, ends: full.ends } : listRow) ??
    (full
      ? {
          id: full.id,
          name: full.name,
          first: full.first,
          last: full.last,
          email: full.email,
          tier: full.tierSlug,
          // The name and price the People row would have carried, resolved from
          // the same tier list the list screen used — so a record opened by its
          // own URL (no list row to fall back on) shows the tier and rate the
          // list would have shown, rather than a dash.
          tierName: tierOptionForSlug(tiers, full.tierSlug)?.name ?? null,
          tierPricePennies: tierOptionForSlug(tiers, full.tierSlug)?.pricePennies ?? null,
          // Server-resolved: a paid-through cancellation is a member, and the
          // dates that decide it are not in this payload (see AdminMemberFull).
          // A role that may not read the membership still reads member or not.
          status: (full.displayStatus as Member["status"] | null) ?? (full.member ? "Active" : deriveStatus(full.storedStatus)),
          // The People facets' facts. Only the list reads them, and a record
          // opened on its own has no list to feed; the committee answer is the
          // one this payload already holds.
          spokeAt: [],
          donatedYears: [],
          onCommittee: full.committee.length > 0,
          newsletter: false,
          renewal: "Manual",
          renews: full.renewalDate || "",
          ends: full.ends,
          joined: full.joined || "",
          memberYears: full.memberYears,
          // 🛑 `accreditationChoice`, NOT A FOURTH RULE: coercing an EMPTY
          // accreditation to "Other" would invent one for a member who holds none on
          // the next Save.
          accreditation: accreditationChoice(full.accreditation) as Accreditation,
          settings: full.settings ?? [],
          clientTypes: full.clientTypes ?? [],
          workTypes: full.workTypes ?? [],
          directoryOptIn: full.directoryOptIn,
          hasPhoto: full.hasPhoto,
          freeYearStage: full.freeYearStage,
        }
      : null)
  );
}

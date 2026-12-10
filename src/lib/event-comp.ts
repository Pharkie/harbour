// Which events the ExCo ticket comp applies to — the vocabulary and the one
// rule, in one place, so the booking panel, the booking service and the Events
// settings screen cannot disagree about what a committee member is going to pay.
//
// 🛑 IT LIVES IN `lib/` BECAUSE THREE CALLERS NEED IT AND TWO OF THEM CANNOT
// IMPORT SERVICES. `services/events.ts` decides the money for real;
// `pages/events/[slug].astro` decides what the panel shows before anybody
// clicks Book; `admin/EventSettings.tsx` is the client bundle and may not
// import `src/services/**` at all. A condition added to only one of them is
// how a panel starts advertising a £0 that checkout then charges for.

/** The category key for the Society's annual conference: a key of
 *  EVENT_CATEGORY_LABEL in lib/format.ts. The key, not the label: the label is
 *  display text. */
export const CONFERENCE_CATEGORY = "conference";

/**
 * How far the comp reaches.
 *
 * 🛑 A SETTING, NOT A RULE IN THE CODE, AND THAT IS THE POINT. Whether a
 * committee member gets a free conference ticket is the committee's call; as a
 * setting, their answer flips a switch rather than needing a developer, a
 * branch and a deploy, and the code is right either way.
 */
export const COMMITTEE_TICKET_SCOPES = ["all_events", "except_conferences", "none"] as const;
export type CommitteeTicketScope = (typeof COMMITTEE_TICKET_SCOPES)[number];

/** The starting position for a fresh install. Mirrors the column default
 *  in migration 20260903T182125. */
export const DEFAULT_COMMITTEE_TICKET_SCOPE: CommitteeTicketScope = "except_conferences";

/** What the settings screen calls each scope. One place, so the radio, any
 *  future report and the audit entry all say the same words. */
export const COMMITTEE_TICKET_SCOPE_LABEL: Record<CommitteeTicketScope, string> = {
  all_events: "All events",
  except_conferences: "All events except conferences",
  none: "No events",
};

/** A stored or posted value → a scope. Anything unrecognised falls back to the
 *  default rather than throwing: this is read on the public event page, and a
 *  bad string in one column must not 500 the booking panel. */
export function parseCommitteeTicketScope(value: string | null | undefined): CommitteeTicketScope {
  return (COMMITTEE_TICKET_SCOPES as readonly string[]).includes(value ?? "") ? (value as CommitteeTicketScope) : DEFAULT_COMMITTEE_TICKET_SCOPE;
}

/**
 * Does the ExCo comp apply to an event in this category, under this scope?
 *
 * Everything else about the comp is unchanged by the scope — one place, once
 * per event, and still independent of membership (see the long note at the comp
 * site in `services/events.ts`). A committee member booking an event the comp
 * does not reach simply books like anyone else: whatever their membership
 * status entitles them to.
 *
 * `none` withholds the comp from every event, whatever its category (null
 * included): the committee's answer when ExCo get no free place.
 *
 * `null` is not a conference. An event with no category at all keeps the comp
 * under any scope that grants one. Withholding it on a missing field would take a benefit
 * away by accident, which is the wrong way round for a rule with one named
 * exception.
 *
 * 🛑 `except_conferences` matches the `conference` key and nothing else, which
 * is also what every report that counts conferences assumes.
 */
export function excoCompApplies(category: string | null | undefined, scope: CommitteeTicketScope): boolean {
  if (scope === "none") return false;
  if (scope === "all_events") return true;
  return category !== CONFERENCE_CATEGORY;
}

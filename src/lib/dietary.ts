// Catering and dietary notes, for any kind of event.
//
// Two event settings: `catered` (the Society supplies the food) and, only on a
// catered event, `asksDietary` (booking asks each place, and each speaker and
// host is sent a link). Pure and client-safe: the event editor, the booking
// panel and the services read the same rules.
//
// 🛑 PER EVENT, NEVER ON THE MEMBER'S RECORD. Unlike access needs (§85), the
// answer is asked at the one or two catered events a year, and it is about a
// meal at that event. A record field would be a new profile question, export
// and erasure column for that, and a stale answer would reach a caterer a
// year on. A member who answered at an earlier event starts with that answer
// filled in (`getOwnLastDietary`), so nobody types it twice, and the place
// holds what they confirmed for this event.

/** The longest answer stored. As for access needs, a limit on runaway input,
 *  not on what somebody may tell us. */
export const DIETARY_MAX = 1000;

/** Trimmed, capped, or null for nothing. */
export function cleanDietary(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, DIETARY_MAX);
  return t || null;
}

/** Whether this event asks for dietary notes: only when catered. */
export function eventAsksDietary(e: { catered: boolean; asksDietary: boolean }): boolean {
  return e.catered && e.asksDietary;
}

/** The record's read view of the two settings. */
export function cateringLabel(e: { catered: boolean; asksDietary: boolean }): string {
  if (!e.catered) return "Not catered";
  return e.asksDietary ? "Catered, asks for dietary notes" : "Catered";
}

/** One row of the catering list: everybody fed, names and requirements only. */
export type CateringRow = { name: string; kind: "attendee" | "speaker" | "host"; dietary: string | null };

/** The "Attending as" word for a catering row. */
export const CATERING_KIND_LABEL: Record<CateringRow["kind"], string> = { attendee: "Attendee", speaker: "Speaker", host: "Host" };

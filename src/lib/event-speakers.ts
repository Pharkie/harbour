import { isEmailAddress } from "./email-address";
import { eventHasPassed } from "./event-attendance";
import { londonLocalToUtc } from "./format";

/**
 * A GUEST SPEAKER'S EMAIL: for the Society only, and never out of Harbour on a
 * public page, a public response or a calendar file. The public side builds
 * each speaker field by field (`SpeakerView` in services/events.ts) and has no
 * email to show. Guests get no account. A guest with an email is linked to a
 * person record, found or made from the address (`saveGuestSpeakers`,
 * services/events.ts); one without stays free text.
 *
 * 🛑 EVERY GUEST SPEAKER ON AN EVENT THAT HAS NOT ENDED HAS ONE. An upcoming
 * event cannot be saved while ANY guest lacks an address, including one saved
 * earlier, and the editor shows each such field as the required-field error.
 * The note to speakers and hosts (services/event-messages.ts) refuses to send
 * while one is missing, for the same reason.
 *
 * 🛑 A PAST EVENT IS LEFT AS IT IS. Imported and finished events hold guests
 * nobody has an address for, and nobody is going to write to them about an
 * event that is over, so refusing the save would only make those events
 * uneditable. There a speaker ADDED or CHANGED needs an email, and an older
 * one untouched is let through and flagged "No email".
 *
 * One function decides it for the form and for the service, so the two cannot
 * disagree.
 */
export type SpeakerLike = { name: string; bio?: string | null; imageId?: string | null; email?: string | null };

const norm = (s: string | null | undefined): string => (s ?? "").trim().replace(/\s+/g, " ");

/** Has no email. */
export const speakerLacksEmail = (s: SpeakerLike): boolean => norm(s.email) === "";

/** The one line for a guest speaker without an email, wherever it is shown:
 *  the editor's field error, the event's read view, and the note dialog. */
export const speakerEmailMissing = (name: string): string => `Add an email address for ${norm(name)}.`;
/** `speakerEmailMissing` for a key that reads no names: it names nobody. */
export const SPEAKER_EMAIL_MISSING_UNNAMED = "A speaker has no email address. Add it in Harbour.";

/**
 * Has the event ended, by the editor's London wall-clock fields? Its end where
 * it has one, else its start: `eventHasPassed`, the rule every other "is it
 * over" question on an event uses. A start that does not parse counts as not
 * ended, so the stricter rule applies.
 */
export const eventEndedLocal = (ev: { startsAtLocal: string; endsAtLocal?: string | null }, now: Date = new Date()): boolean =>
  eventHasPassed({ startsAt: londonLocalToUtc(ev.startsAtLocal), endsAt: ev.endsAtLocal ? londonLocalToUtc(ev.endsAtLocal) : null }, now);

/** The same speaker as saved before, unchanged: name, biography and picture. */
const sameAs = (a: SpeakerLike, b: SpeakerLike): boolean =>
  norm(a.name).toLowerCase() === norm(b.name).toLowerCase() && norm(a.bio) === norm(b.bio) && (a.imageId ?? null) === (b.imageId ?? null);

/**
 * What is wrong with a speaker list about to be saved, by position in `next`.
 * `before` is the list as it stands now, which matters only once the event has
 * `ended`. A speaker with no name is not checked: the save drops it as a
 * half-filled row.
 */
export function speakerEmailErrors(next: readonly SpeakerLike[], before: readonly SpeakerLike[], { ended }: { ended: boolean }): Map<number, string> {
  const errors = new Map<number, string>();
  // On a past event, each older speaker without an email excuses ONE unchanged
  // copy of itself, so adding a second "Ruth Akintola" still needs an address.
  // On an event still to come, nothing is excused.
  const excusable = ended ? before.filter(speakerLacksEmail).slice() : [];
  next.forEach((s, i) => {
    if (!norm(s.name)) return;
    const email = norm(s.email);
    if (email) {
      if (!isEmailAddress(email)) errors.set(i, "That doesn’t look like an email address.");
      return;
    }
    const at = excusable.findIndex((b) => sameAs(b, s));
    if (at >= 0) {
      excusable.splice(at, 1);
      return;
    }
    errors.set(i, speakerEmailMissing(s.name));
  });
  return errors;
}

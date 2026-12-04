import { and, eq, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventPeople, events, members } from "../db/schema/index.js";
import { cleanDietary, eventAsksDietary } from "../lib/dietary.js";
import { eventDays } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { dietaryLinkToken, verifyDietaryLink } from "./unsubscribe.js";

// A SPEAKER'S OR HOST'S DIETARY NOTES (lib/dietary.ts). They are on the
// programme (`event_people`) and usually hold no booked place, so the booking
// form never asks them. On a catered event that asks, each copy of the note to
// speakers and hosts carries a link signed for that person and that event
// (services/event-messages.ts); the link opens a one-box form and the answer
// lands on their programme row, which the catering list reads.
//
// No sign-in: a guest speaker is a contact with no password. The signature is
// the whole of the access, as for a certificate link.

/** The page a speaker's link opens. */
export function speakerDietaryPath(slug: string, eventId: string, memberId: string): string {
  return `/events/${encodeURIComponent(slug)}/dietary?m=${memberId}&t=${dietaryLinkToken(memberId, eventId)}`;
}

export type SpeakerDietaryForm = { eventId: string; slug: string; title: string; when: string; name: string; dietary: string };

/** What the form shows, for a valid link to a catered event that asks, on
 *  which this person is on the programme. Null for anything else. */
export async function speakerDietaryForm(event: { slug: string } | { id: string }, memberId: string, token: string): Promise<SpeakerDietaryForm | null> {
  if (!UUID_RE.test(memberId)) return null;
  if ("id" in event && !UUID_RE.test(event.id)) return null;
  const [row] = await db
    .select({
      eventId: events.id,
      slug: events.slug,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      catered: events.catered,
      asksDietary: events.asksDietary,
      cancelledAt: events.cancelledAt,
      billed: eventPeople.name,
      dietary: eventPeople.dietaryRequirements,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(events)
    .innerJoin(eventPeople, and(eq(eventPeople.eventId, events.id), eq(eventPeople.memberId, memberId)))
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where("id" in event ? eq(events.id, event.id) : eq(events.slug, event.slug))
    .limit(1);
  if (!row || row.cancelledAt || !eventAsksDietary(row) || !verifyDietaryLink(memberId, row.eventId, token)) return null;
  return {
    eventId: row.eventId,
    slug: row.slug,
    title: row.title,
    when: eventDays(row.startsAt, row.endsAt),
    name: row.billed?.trim() || nameOf(row),
    dietary: row.dietary ?? "",
  };
}

/** Store the answer a signed link sent. Blank clears it. False for a link
 *  that does not open the form (`speakerDietaryForm`). */
export async function saveSpeakerDietary(eventId: string, memberId: string, token: string, text: unknown): Promise<boolean> {
  const form = await speakerDietaryForm({ id: eventId }, memberId, token);
  if (!form) return false;
  await db
    .update(eventPeople)
    .set({ dietaryRequirements: cleanDietary(text) })
    .where(and(eq(eventPeople.eventId, form.eventId), eq(eventPeople.memberId, memberId)));
  return true;
}

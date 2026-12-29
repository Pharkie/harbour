import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { audienceCounts, everyoneAtEvent, programmeRecipients, type AudienceCounts, type AudienceEntry, type EventNoteAudience, type EventNoteSent, type SpeakerNoteAudience } from "../lib/event-notes.js";
import { eventHasPassed } from "../lib/event-attendance.js";
import { speakerEmailMissing, speakerLacksEmail } from "../lib/event-speakers.js";
import { eventWhen } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { eventMessages, eventPeople, events, members } from "../db/schema/index.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { actionEmail, noticeEmail } from "./email-templates.js";
import { deliverEventEmail, eventBookedRecipients, eventNotices, loadEventForEmail, type EventEmailContext } from "./event-reminders.js";
import { eventOrganiserRecipients } from "./event-organisers.js";
import { nameOf } from "../lib/member-name.js";
import { eventAsksDietary } from "../lib/dietary.js";
import { speakerDietaryPath } from "./event-dietary.js";

// An event's NOTES: one-off emails an organiser writes from the event record.
// Two audiences, one path:
//
//  - to ATTENDEES ("Tube strike tomorrow, plan ahead"): EVERYONE AT THE EVENT,
//    the people booked, the speakers and the hosts, one copy per address,
//    ignoring the marketing opt-out (they booked or they are taking part);
//  - to SPEAKERS AND HOSTS: everyone named on the
//    programme, member speakers and hosts and guest speakers with an address.
//
// Both are transactional, sent at once through `deliverEventEmail` (the SES
// pacing campaigns use), in the same template, and logged as one
// event_messages row each (the record on the Emails tab, `audience` saying
// which) plus a member_communications row per person reached. A free-text
// guest speaker has no record, so no row.

export type EventMessageRow = { id: string; subject: string; body: string; sentAt: string; recipientCount: number; audience: EventNoteAudience };

/**
 * The event an actor is about to write a note on, once the per-event gate
 * allows it: Events write ON THIS EVENT, which for a Conference organiser means
 * a conference and nothing else (docs/roles.md, "Emails from Events"). Both
 * sends and the speaker list (which shows guests' addresses) come through here.
 * Anyone without Events is refused before the lookup, so an event's existence
 * is not something a member can probe for.
 */
async function notedEvent(actor: Actor, eventId: string): Promise<EventEmailContext> {
  await assertEventAccess(actor, eventId, "write");
  const ev = UUID_RE.test(eventId) ? await loadEventForEmail(eventId) : null;
  if (!ev) throw new ServiceError("not_found", "Unknown event");
  return ev;
}

/**
 * The organiser's free text wrapped in the Society template, with a small event
 * context footer + a link back to the event. The same for both audiences.
 *
 * 🛑 NO LINK WHILE THE EVENT IS UNPUBLISHED. Its page answers only a published
 * event, so the button would open "We couldn't find that event" for every
 * speaker briefed on a draft (the speaker note is drawn on every event).
 */
export function renderEventMessage(ev: EventEmailContext, subject: string, body: string, dietaryUrl?: string) {
  const online = ev.format === "online" || ev.format === "hybrid";
  const where = ev.venue ?? (online ? "Online" : "To be confirmed");
  const footer = `About this event: ${ev.title}, ${eventWhen(ev.startsAt, ev.endsAt)} · ${where}`;
  // A speaker's copy on a catered event that asks: the button is their own
  // dietary link (services/event-dietary.ts), on a draft as on a live event.
  if (dietaryUrl) return actionEmail({ heading: subject, message: body, ctaLabel: "Tell us about any dietary needs", ctaUrl: dietaryUrl, footerNote: footer });
  if (!ev.published) return noticeEmail({ heading: subject, message: body, footerNote: footer });
  return actionEmail({ heading: subject, message: body, ctaLabel: "View event details", ctaUrl: `${baseUrl()}/events/${ev.slug}`, footerNote: footer });
}

/** The notes sent from an event, to either audience, newest first. Events (read). */
export async function listEventMessages(actor: Actor, eventId: string): Promise<EventMessageRow[]> {
  if (!UUID_RE.test(eventId)) return [];
  await assertEventAccess(actor, eventId, "read");
  const rows = await db.select().from(eventMessages).where(eq(eventMessages.eventId, eventId)).orderBy(desc(eventMessages.sentAt));
  return rows.map((r) => ({ id: r.id, subject: r.subject, body: r.body, sentAt: r.sentAt.toISOString(), recipientCount: r.recipientCount, audience: r.audience }));
}

function cleanNote(subject: string, body: string): { subj: string; text: string } {
  const subj = subject.trim();
  const text = body.trim();
  if (!subj || !text) throw new ServiceError("invalid", "A subject and a message are both required.");
  return { subj, text };
}

/** Log one note against its event. `recipientCount` is how many it WENT to
 *  (what SES accepted), as an event reminder records it: with email off that
 *  is 0, and the log says so rather than counting the list. */
async function logNote(ev: EventEmailContext, actor: Actor, audience: EventNoteAudience, subj: string, text: string, recipientCount: number): Promise<string> {
  const [row] = await db
    .insert(eventMessages)
    .values({ eventId: ev.id, subject: subj, body: text, sentBy: actor?.id ?? null, recipientCount, audience })
    .returning({ id: eventMessages.id });
  return row!.id;
}

/**
 * EVERYONE AT AN EVENT, one entry per address, each with why they are on the
 * list (`everyoneAtEvent`): the ticket holders, the programme's speakers and
 * hosts (guest speakers with an address included), and the event's Hosts list.
 * Erased members are left out. A guest speaker with no address is not a
 * recipient here; the speakers-and-hosts note is the one that stops for them.
 */
export async function eventEveryone(ev: { id: string; startsAt: Date; endsAt: Date | null }): Promise<AudienceEntry[]> {
  const [booked, programme, hosts] = await Promise.all([eventBookedRecipients(ev.id), eventProgramme(ev), eventOrganiserRecipients(ev.id)]);
  return everyoneAtEvent({ booked, programme: programme.recipients, hosts });
}

/** The count by kind, for the compose screen. Events (write), as the send. */
export async function eventAttendeeAudience(actor: Actor, eventId: string): Promise<AudienceCounts> {
  return audienceCounts(await eventEveryone(await notedEvent(actor, eventId)));
}

/** Send a one-off message to everyone at an event: the people booked, the
 *  speakers and the hosts. Wraps the text in the Society template (transactional),
 *  logs one event_messages row, and puts each message SES accepted on that
 *  person's timeline. */
export async function sendEventMessage(actor: Actor, eventId: string, subject: string, body: string): Promise<{ id: string } & EventNoteSent> {
  const ev = await notedEvent(actor, eventId);
  const { subj, text } = cleanNote(subject, body);
  const recipients = await eventEveryone(ev);
  if (recipients.length === 0) throw new ServiceError("invalid", "Nobody at this event has an email address in Harbour yet.");

  const rendered = renderEventMessage(ev, subj, text);
  const once = `event-message:${ev.id}:${Date.now()}`;
  const notices = eventNotices(subj, once);
  const sent = await deliverEventEmail({ recipients, subject: subj, render: () => rendered, kind: "event-message", sentBy: actor?.id ?? "system", onceKey: once, onMissed: notices.onMissed });
  await notices.tell();
  const id = await logNote(ev, actor, "attendees", subj, text, sent);
  return { id, sent, addressed: recipients.length };
}

/**
 * Everyone named on an event's programme who has an address, ONE ENTRY PER
 * ADDRESS, plus the guest speakers with none, by name, when the event has not
 * ended (`SpeakerNoteAudience` in lib/event-notes.ts).
 *
 * The people list first (the members picked from People, then the guest
 * speakers with a person, each in programme order, a guest by the name the
 * event bills them under), then the free-text guests, so that
 * `programmeRecipients` keeps a person's entry when free text repeats their
 * address. Each person's note is on their record.
 *
 * 🛑 A GUEST WITHOUT AN EMAIL ON AN UPCOMING EVENT STOPS THE SEND. Every
 * guest speaker on an event still to come must have one
 * (lib/event-speakers.ts); one without is a gap to fill, not a recipient to
 * skip, and a note that went to everyone else would tell the sender the
 * programme had heard. On a past event the guest is simply not a recipient.
 *
 * Erased members are left out, as `eventBookedRecipients` leaves them out.
 */
export async function eventProgramme(ev: { id: string; startsAt: Date; endsAt: Date | null }): Promise<SpeakerNoteAudience> {
  const people = await db
    .select({ memberId: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, billed: eventPeople.name, email: members.email, role: eventPeople.role })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(eq(eventPeople.eventId, ev.id))
    .orderBy(sql`${eventPeople.name} is not null`, asc(eventPeople.position));
  const [row] = await db.select({ speakers: events.speakers }).from(events).where(eq(events.id, ev.id)).limit(1);
  const guests = (row?.speakers ?? []).filter((s) => !s.personId && (s.name ?? "").trim());

  const recipients = programmeRecipients([
    ...people.map((p) => ({ name: p.billed?.trim() || nameOf(p), role: p.role, email: p.email, memberId: p.memberId })),
    ...guests.map((g) => ({ name: g.name.trim(), role: "speaker" as const, email: (g.email ?? "").trim() || null, memberId: null })),
  ]);
  const missingEmail = eventHasPassed(ev, new Date()) ? [] : guests.filter(speakerLacksEmail).map((g) => g.name.trim());
  return { recipients, missingEmail };
}

/** The speakers-and-hosts note's recipients, for its dialog. It shows guests'
 *  addresses, so it is gated as the send is. */
export async function listSpeakerNoteRecipients(actor: Actor, eventId: string): Promise<SpeakerNoteAudience> {
  const audience = await eventProgramme(await notedEvent(actor, eventId));
  return { recipients: audience.recipients, missingEmail: audience.missingEmail };
}

/** Send a one-off note to everyone named on an event's programme. Same
 *  template, same sender, same log as the attendee note. Refused while a guest
 *  speaker on an upcoming event has no email (`eventProgramme`). */
export async function sendSpeakerNote(actor: Actor, eventId: string, subject: string, body: string): Promise<{ id: string } & EventNoteSent> {
  const ev = await notedEvent(actor, eventId);
  const { subj, text } = cleanNote(subject, body);
  const { recipients: people, missingEmail } = await eventProgramme(ev);
  if (missingEmail.length > 0) throw new ServiceError("invalid", speakerEmailMissing(missingEmail[0]!));
  const recipients = people.flatMap((p) => (p.email ? [{ id: p.memberId, email: p.email, name: p.name }] : []));
  if (recipients.length === 0) throw new ServiceError("invalid", "Nobody on the programme has an email address.");

  const rendered = renderEventMessage(ev, subj, text);
  // 🛑 ON A CATERED EVENT THAT ASKS, EACH COPY IS ITS RECIPIENT'S OWN: the
  // button opens a form signed for that person and this event. A free-text
  // guest has no record to hold an answer and gets the shared copy.
  const [flags] = await db.select({ catered: events.catered, asksDietary: events.asksDietary }).from(events).where(eq(events.id, ev.id)).limit(1);
  const asks = !!flags && eventAsksDietary(flags);
  const render = (m: { id: string | null }) => (asks && m.id ? renderEventMessage(ev, subj, text, `${baseUrl()}${speakerDietaryPath(ev.slug, ev.id, m.id)}`) : rendered);
  const once = `event-speaker-note:${ev.id}:${Date.now()}`;
  const notices = eventNotices(subj, once);
  const sent = await deliverEventEmail({ recipients, subject: subj, render, kind: "event-speaker-note", sentBy: actor?.id ?? "system", onceKey: once, onMissed: notices.onMissed });
  await notices.tell();
  const id = await logNote(ev, actor, "speakers", subj, text, sent);
  return { id, sent, addressed: recipients.length };
}

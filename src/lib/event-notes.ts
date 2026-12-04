import type { EventPersonRole } from "./event-people";

/**
 * AN EVENT NOTE: a one-off email an organiser writes from the event record.
 * Two audiences, one send path (services/event-messages.ts) and one log (the
 * Emails tab's Notes), so this file holds what the admin island and the
 * service both need to agree on.
 *
 * - `attendees`: everyone at the event: those booked, the speakers, and the
 *   hosts (the people picked as a host and the event's Hosts list), one copy
 *   per address (`everyoneAtEvent`).
 * - `speakers`: everyone named on the programme: the people list
 *   (`event_people`: member speakers and hosts, and guest speakers with an
 *   email) and the free-text guests (`events.speakers`). Not the organisers,
 *   who are not on the programme.
 */
export const EVENT_NOTE_AUDIENCES = ["attendees", "speakers"] as const;
export type EventNoteAudience = (typeof EVENT_NOTE_AUDIENCES)[number];

/** The tag on each row of the Emails tab's log. */
export const EVENT_NOTE_AUDIENCE_LABEL: Record<EventNoteAudience, string> = {
  attendees: "Attendees",
  speakers: "Speakers and hosts",
};

/** What a note's send answers: how many it went to, of how many it was
 *  addressed to. They differ when a message failed or email is off. */
export type EventNoteSent = { sent: number; addressed: number };

/**
 * The line the note dialog shows once the send has run: what WENT, never the
 * size of the list, so a note nobody received does not read as delivered.
 * `noun` is the addressed count's own word ("attendees", "people").
 */
export function eventNoteSentLine({ sent, addressed }: EventNoteSent, noun: (n: number) => string): string {
  return sent === addressed ? `Sent to ${sent} ${noun(sent)}.` : `Sent to ${sent} of ${addressed} ${noun(addressed)}.`;
}

/** Somebody named on an event's programme, as the note dialog lists them.
 *  `memberId` is set for everyone on the people list (so the note lands on
 *  their record), and null on a free-text guest. `email` is null
 *  only on the way in, for a guest speaker saved without one: the recipient
 *  list never carries them (see `SpeakerNoteAudience`). */
export type ProgrammePerson = {
  name: string;
  role: EventPersonRole;
  email: string | null;
  memberId: string | null;
};

/**
 * What the note dialog is told, and what the send checks.
 *
 * - `recipients`: one entry per address, every one with an email.
 * - `missingEmail`: the guest speakers with no email, by name, on an event
 *   that has NOT ended. Every guest on such an event must have one
 *   (lib/event-speakers.ts), so while this is not empty the note cannot be
 *   sent: the dialog names each with the editor's own error and a link to the
 *   speakers editor. On a past event it is always empty, and a guest without
 *   an email is simply not a recipient.
 */
export type SpeakerNoteAudience = { recipients: ProgrammePerson[]; missingEmail: string[] };

const addressKey = (email: string): string => email.trim().toLowerCase();

/**
 * The programme with ONE ENTRY PER ADDRESS, in the order given (the service
 * passes linked members first, then guests, each in programme order).
 *
 * 🛑 FIRST ONE WINS, so a member listed as a speaker AND named again as a guest
 * with the same address is written to once, under their member entry, which is
 * the one whose record the note is logged on. Addresses compare without case
 * or surrounding space: a guest typed "Dana@Example.org" is the member
 * dana@example.org.
 *
 * Anyone with no address is left out: they are not a recipient. Whether that
 * stops the send is the service's question (`SpeakerNoteAudience`).
 */
export function programmeRecipients(people: readonly ProgrammePerson[]): ProgrammePerson[] {
  const seen = new Set<string>();
  const out: ProgrammePerson[] = [];
  for (const p of people) {
    const email = (p.email ?? "").trim();
    if (!email) continue;
    const key = addressKey(email);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...p, email });
  }
  return out;
}

/** Whether a note to speakers and hosts would reach anybody. The event record
 *  hides its button when it would not: a linked member always has an address,
 *  a guest needs one typed in. */
export function programmeReachable(people: readonly unknown[], speakers: readonly { email?: string | null }[]): boolean {
  return people.length > 0 || speakers.some((s) => (s.email ?? "").trim() !== "");
}

/** Why somebody is on the "Email all attendees" list. A person who is more than
 *  one is counted once, under the first of these: booked, speaker, host. */
export type AudienceKind = "booked" | "speaker" | "host";

/** One address on the everyone list. `id` is null for a guest speaker, who has
 *  no record to log the email on. */
export type AudienceEntry = { id: string | null; email: string; kind: AudienceKind };

/**
 * EVERYONE AT AN EVENT, ONE ENTRY PER ADDRESS: those booked, then the
 * programme's speakers and hosts, then the event's Hosts list. First one wins,
 * so a speaker who also booked is a booked entry, written to once. Addresses
 * compare without case or surrounding space; an entry with none is left out.
 */
export function everyoneAtEvent(parts: {
  booked: readonly { id: string; email: string }[];
  programme: readonly ProgrammePerson[];
  hosts: readonly { id: string; email: string }[];
}): AudienceEntry[] {
  const seen = new Set<string>();
  const out: AudienceEntry[] = [];
  const add = (id: string | null, email: string | null, kind: AudienceKind) => {
    const address = (email ?? "").trim();
    if (!address) return;
    const key = addressKey(address);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id, email: address, kind });
  };
  for (const b of parts.booked) add(b.id, b.email, "booked");
  for (const p of parts.programme) add(p.memberId, p.email, p.role === "host" ? "host" : "speaker");
  for (const h of parts.hosts) add(h.id, h.email, "host");
  return out;
}

export type AudienceCounts = { total: number; booked: number; speakers: number; hosts: number };

export function audienceCounts(entries: readonly AudienceEntry[]): AudienceCounts {
  const n = (k: AudienceKind) => entries.filter((e) => e.kind === k).length;
  return { total: entries.length, booked: n("booked"), speakers: n("speaker"), hosts: n("host") };
}

/** The line the compose screen opens with: "24 people: 20 booked, 3 speakers,
 *  1 host". A kind nobody is left out. */
export function audienceLine(c: AudienceCounts): string {
  if (c.total === 0) return "Nobody to email yet";
  const parts = [
    c.booked > 0 ? `${c.booked} booked` : "",
    c.speakers > 0 ? `${c.speakers} ${c.speakers === 1 ? "speaker" : "speakers"}` : "",
    c.hosts > 0 ? `${c.hosts} ${c.hosts === 1 ? "host" : "hosts"}` : "",
  ].filter(Boolean);
  return `${c.total} ${c.total === 1 ? "person" : "people"}: ${parts.join(", ")}`;
}

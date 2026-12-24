import { and, eq, inArray, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { eventWhen } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";
import { eventSpeakerEmails, events, eventTickets, members } from "../db/schema/index.js";
import { eventOrganiserRecipients } from "./event-organisers.js";
import { eventProgramme } from "./event-messages.js";
import { speakerJoinUrl } from "./event-zoom.js";
import { deliverEventEmail, eventNotices, loadEventForEmail, type EventEmailContext } from "./event-reminders.js";
import { resolveSystemEmail } from "./system-emails.js";

// The two emails an event sends to the people who run it: its speakers and
// hosts (the programme's speakers and hosts, guests with an address included,
// and the event's Hosts list).
//
//  - BRIEFING: the details and the joining link. Sent when the event is
//    published, and when somebody is added to an event that is already
//    published (`sendSpeakerBriefings`, called by `updateEvent`).
//  - DAY BEFORE: the same again, about 24 hours before the start, with the
//    names of those who have booked. Sent by the attend reminder's job
//    (`runEventReminder`), so it follows that job's schedule and guards.
//
// Nothing else is sent to them automatically: no email per booking or per
// cancellation.
//
// 🛑 ONCE PER PERSON PER KIND, held by `event_speaker_emails`, not by the
// caller. A save that does not touch the programme, a second publish, a job
// that runs twice all find the row and send nothing. The row is written before
// the email leaves and taken back when nothing went, so a send that failed (or
// email being off) is tried again the next time.
//
// 🛑 THE LIST OF WHO HAS BOOKED IS STAFF-ONLY DATA, and these emails are the
// only place it goes: to the people running the event, never to a booker.

type Kind = "briefing" | "day-before";
type Person = { id: string | null; email: string; firstName: string; lastName: string; role: "speaker" | "host" };

const addressKey = (email: string): string => email.trim().toLowerCase();

/** Everyone these emails go to, as ids: who the attend reminder leaves to
 *  them, so nobody gets both. */
export async function speakerAndHostIds(eventId: string): Promise<Set<string>> {
  const ev = await loadEventForEmail(eventId);
  return new Set(ev ? (await speakersAndHosts(ev)).flatMap((p) => (p.id ? [p.id] : [])) : []);
}

/** The people these emails go to, one per address: the programme first (a
 *  member by their record's first name, a guest by the first word of the name
 *  they are billed under), then the event's Hosts list. */
async function speakersAndHosts(ev: EventEmailContext): Promise<Person[]> {
  const programme = (await eventProgramme(ev)).recipients;
  const ids = programme.flatMap((p) => (p.memberId ? [p.memberId] : []));
  const names = new Map<string, { firstName: string; lastName: string }>();
  if (ids.length > 0) for (const m of await db.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, ids))) names.set(m.id, m);

  const out: Person[] = [];
  const seen = new Map<string, Person>();
  const add = (p: Person) => {
    const key = addressKey(p.email);
    if (!p.email.trim()) return;
    const had = seen.get(key);
    // One email per address. A free-text guest whose address is a host's or a
    // member's is that person: they take the record's id, so the attend
    // reminder leaves them to this email.
    if (had) {
      if (!had.id && p.id) had.id = p.id;
      return;
    }
    seen.set(key, p);
    out.push(p);
  };
  for (const p of programme) {
    if (!p.email) continue;
    const [first = "", ...rest] = p.name.trim().split(/\s+/);
    const rec = p.memberId ? names.get(p.memberId) : undefined;
    add({ id: p.memberId, email: p.email, firstName: rec?.firstName || first, lastName: rec ? rec.lastName : rest.join(" "), role: p.role });
  }
  for (const h of await eventOrganiserRecipients(ev.id)) add({ id: h.id, email: h.email, firstName: h.firstName, lastName: h.lastName, role: "host" });
  return out;
}

const online = (ev: EventEmailContext): boolean => ev.format === "online" || ev.format === "hybrid";

/** What the two emails say about the event. The joining link is their own
 *  (Harbour's Zoom meeting takes registrations, `speakerJoinUrl`), else the
 *  event's, else the meeting's; the button is the join when there is one. */
function eventVars(ev: EventEmailContext, p: Person, personal: string | null, zoomJoinUrl: string | null): { vars: Record<string, string>; ctaUrl: string } {
  const link = personal || ev.joinUrl || zoomJoinUrl;
  const join = online(ev) && link ? link : "";
  return {
    vars: {
      first_name: p.firstName,
      role_line: p.role === "host" ? "hosting" : "speaking at",
      event_title: ev.title,
      event_date: eventWhen(ev.startsAt, ev.endsAt),
      event_where: ev.venue ?? (online(ev) ? "Online" : "To be confirmed"),
      join_url: join,
      cta_label: join ? "Join online" : "View event details",
    },
    ctaUrl: join || `${baseUrl()}/events/${ev.slug}`,
  };
}

/** Send one kind to everyone who has not had it. Returns how many went. */
async function sendKind(ev: EventEmailContext, kind: Kind, extra: Record<string, string> = {}): Promise<number> {
  let went = 0;
  let notices: ReturnType<typeof eventNotices> | undefined;
  const [meeting] = await db.select({ url: events.zoomJoinUrl }).from(events).where(eq(events.id, ev.id)).limit(1);
  for (const p of await speakersAndHosts(ev)) {
    const recipientKey = p.id ?? `guest:${addressKey(p.email)}`;
    // A guest speaker later linked to a record keeps the one email: their
    // address's earlier row counts as theirs.
    if (p.id && (await db.select({ id: eventSpeakerEmails.id }).from(eventSpeakerEmails).where(and(eq(eventSpeakerEmails.eventId, ev.id), eq(eventSpeakerEmails.kind, kind), eq(eventSpeakerEmails.recipientKey, `guest:${addressKey(p.email)}`))).limit(1)).length > 0) continue;
    const [claim] = await db.insert(eventSpeakerEmails).values({ eventId: ev.id, kind, recipientKey }).onConflictDoNothing().returning({ id: eventSpeakerEmails.id });
    if (!claim) continue; // already sent to them
    const personal = online(ev) ? await speakerJoinUrl(ev.id, p) : null;
    const { vars, ctaUrl } = eventVars(ev, p, personal, meeting?.url ?? null);
    const { subject, email } = await resolveSystemEmail(kind === "briefing" ? "event-speaker-briefing" : "event-speaker-day-before", { vars: { ...vars, ...extra }, ctaUrl });
    let queued = false;
    const once = `event-speaker-${kind}:${ev.id}`;
    notices ??= eventNotices(subject, once);
    const sent = await deliverEventEmail({
      recipients: [{ id: p.id, email: p.email, name: `${p.firstName} ${p.lastName}`.trim() }],
      subject,
      render: () => email,
      kind: kind === "briefing" ? "event-speaker-briefing" : "event-speaker-day-before",
      sentBy: "system",
      onceKey: once,
      onMissed: notices.onMissed,
      resend: {
        headlines: { refused: { one: "An event email couldn’t be sent", many: "Event emails couldn’t be sent" }, unconfirmed: { one: "An event email is not confirmed as sent", many: "Event emails are not confirmed as sent" } },
        queued: () => {
          queued = true;
        },
      },
    });
    // A queued one keeps its ledger row, so no later save sends it too.
    if (sent === 0 && !queued) await db.delete(eventSpeakerEmails).where(eq(eventSpeakerEmails.id, claim.id));
    went += sent;
  }
  await notices?.tell();
  return went;
}

/**
 * The details and joining link, to each speaker and host who has not had them,
 * IF the event is published, still to come and not called off. Called after a
 * save that published the event or changed who is on it; with nothing new it
 * sends nothing. Best-effort: the caller must not fail a save over it.
 */
export async function sendSpeakerBriefings(eventId: string): Promise<number> {
  const ev = await loadEventForEmail(eventId);
  if (!ev || !ev.published || ev.cancelled || ev.startsAt.getTime() <= Date.now()) return 0;
  return sendKind(ev, "briefing");
}

/**
 * Whether saving this event as published, with these people added, would send a
 * briefing at once: somebody on it who has an address and has not had one, on
 * an event still to come. A key's publish or change asks this first
 * (services/agent-soon-email.ts): an email going now leaves its owner no time
 * to read the change first, so the call is Harbour's alone.
 */
export async function briefingGoesNow(eventId: string, opts: { members?: string[]; addresses?: string[]; publishing?: boolean } = {}): Promise<boolean> {
  const addedMemberIds = opts.members ?? [];
  const addedAddresses = opts.addresses ?? [];
  const ev = await loadEventForEmail(eventId);
  if (!ev || (!ev.published && !opts.publishing) || ev.cancelled || ev.startsAt.getTime() <= Date.now()) return false;
  const people = await speakersAndHosts(ev);
  const keys = new Set(people.map((p) => p.id ?? `guest:${addressKey(p.email)}`));
  const extra = addedMemberIds.filter((id) => !keys.has(id));
  if (extra.length > 0) {
    for (const m of await db.select({ id: members.id, email: members.email }).from(members).where(and(inArray(members.id, extra), isNull(members.deletedAt)))) {
      if (m.email.trim()) {
        keys.add(m.id);
        people.push({ id: m.id, email: m.email, firstName: "", lastName: "", role: "speaker" });
      }
    }
  }
  for (const a of addedAddresses) if (a.trim() && !keys.has(`guest:${addressKey(a)}`)) people.push({ id: null, email: a, firstName: "", lastName: "", role: "speaker" });
  if (people.length === 0) return false;
  const had = await db.select({ key: eventSpeakerEmails.recipientKey }).from(eventSpeakerEmails).where(and(eq(eventSpeakerEmails.eventId, eventId), eq(eventSpeakerEmails.kind, "briefing")));
  const hadKeys = new Set(had.map((h) => h.key));
  return people.some((p) => !hadKeys.has(p.id ?? `guest:${addressKey(p.email)}`) && !(p.id && hadKeys.has(`guest:${addressKey(p.email)}`)));
}

/** The names of those booked, in booking order: the member's name, or the
 *  name given for the place when it has no record. Erased members are left out. */
async function bookedNames(eventId: string): Promise<string[]> {
  const rows = await db
    .select({ id: members.id, deletedAt: members.deletedAt, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, given: eventTickets.attendeeName })
    .from(eventTickets)
    .leftJoin(members, eq(members.id, eventTickets.memberId))
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)))
    .orderBy(eventTickets.createdAt);
  const names = rows.flatMap((r) => (r.id ? (r.deletedAt ? [] : [nameOf(r)]) : r.given?.trim() ? [r.given.trim()] : []));
  return [...new Set(names)];
}

/**
 * The email about 24 hours before the start, to each speaker and host who has
 * not had it: the joining link again and who has booked. Run by the attend
 * reminder's job, which has already checked the event is published, to come
 * and not called off.
 */
export async function sendSpeakerDayBefore(eventId: string): Promise<number> {
  const ev = await loadEventForEmail(eventId);
  if (!ev || !ev.published || ev.cancelled || ev.startsAt.getTime() <= Date.now()) return 0;
  return sendKind(ev, "day-before", { booked: (await bookedNames(eventId)).join(", ") });
}

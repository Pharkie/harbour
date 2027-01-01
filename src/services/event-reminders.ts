import { and, count, eq, isNull, ne } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { descriptionToText } from "../lib/event-description.js";
import { UUID_RE } from "../lib/ids.js";
import { eventWhen, priceLine, venueLabel } from "../lib/format.js";
import { isReminderOffset, reminderOffsetLabel, reminderSendAt } from "../lib/event-reminders.js";
import { eventReminders, eventTickets, events, memberCommunications, members, savedViews, venues } from "../db/schema/index.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertReminderAccess } from "./event-access.js";
import { audienceRecipientsFor, listReminderAudiences } from "./campaigns.js";
import { detailsEmail, type FooterLinks, type RenderedEmail } from "./email-templates.js";
import { bulkSend, UNANSWERED_STOP } from "./bulk-send.js";
import { isEmailConfigured, sendEmail } from "./email.js";
import { recordSystemEmailSend, sendWasHeld } from "./system-emails.js";
import { type EmailAttachment, SUPPRESSED_DETAIL } from "./ses.js";
import { queueSend } from "./scheduled-emails.js";
import { marketingFooterLinks } from "./unsubscribe.js";
import { type MissedEmail, guestWho, tellStaffMissed } from "./refused-email-notice.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";

// Automated event reminders. An event carries 0..n reminders to book (who = a
// saved view, when = a fixed offset before the start); each is a
// scheduled pg-boss job that, at its time, emails the still-un-booked, opted-in
// audience the templated event-reminder — UNLESS the event is unpublished, past,
// or full. Category is always "event-reminders", so a member who's turned those
// off (see lib/email-prefs.ts) is skipped. sentAt makes firing idempotent.
//
// 🛑 A REMINDER TO BOOK IS ADDED ONLY WITH THE EMAILS SECTION. Its audience
// is people the event has never met, so it needs `emails` edit as well as the
// event. The Events admin and the Conference organiser email only their
// event's own people (the attend reminder here, the notes in
// event-messages.ts); a wider audience is the Emails admin's campaign. A
// reminder already on an event keeps its schedule, and the event's own staff
// may still remove it.

const BASE_URL = baseUrl();
const REMINDER_CATEGORY = "event-reminders" as const;

// The book-reminder schedule a new event starts with (3 weeks + 3 days, to the
// "Active members" view — see createDefaultReminders), when whoever made it may
// add one. Removable per event.
export const DEFAULT_REMINDER_OFFSETS = [21, 3];

// The attend reminder ("see you there", to people who've booked) fires a fixed 24h
// before — a pure on/off toggle, no offset choice. On by default on new events.
export const ATTEND_OFFSET_DAYS = 1;
const ATTEND_LABEL = "Booked attendees";

export type EventReminderRow = {
  id: string;
  offsetDays: number;
  offsetLabel: string;
  audienceKey: string | null;
  audienceLabel: string;
  sendAt: string;
  sentAt: string | null;
  recipientCount: number;
  /** scheduled | sent | past (missed its window, unsent) | paused (event is full). */
  status: "scheduled" | "sent" | "past" | "paused";
};

function audienceKeyOf(r: { audienceViewId: string | null }): string | null {
  return r.audienceViewId ? `view:${r.audienceViewId}` : null;
}

/** "1 hour" / "1.5 hours" / "2 hours" — CPD hours for an email detail row. */
const hoursLabel = (h: number): string => `${h} ${h === 1 ? "hour" : "hours"}`;

/** A short plain-text excerpt of the event description, truncated at a word
 *  boundary — enough for a reader to gauge interest.
 *
 *  🛑 THE HTML STRIPPING IS `descriptionToText`, NOT A SECOND COPY OF IT. The
 *  description is stored in two formats (lib/event-description.ts) and this is
 *  the only email that shows any of it; a private strip here would be a
 *  formatter maintained in two places, and the one that drifted would be the
 *  one nobody looks at. Email HTML is its own constraint, so this stays a
 *  PLAINTEXT downgrade of the rich version rather than the markup itself. */
function excerpt(s: string | null, max = 200): string | null {
  if (!s) return null;
  const plain = descriptionToText(s)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // markdown links → their text
    .replace(/[#*_>`]/g, "") // stray markdown marks
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${cut.slice(0, at > 40 ? at : max).trimEnd()}…`;
}

/** The event fields every event email needs, with the venue resolved to one label
 *  string. Shared by the book reminder, the attend reminder, the "message
 *  attendees" broadcast, and the test previews — one place fetches the event. */
export type EventEmailContext = {
  id: string;
  title: string;
  slug: string;
  startsAt: Date;
  endsAt: Date | null;
  format: string;
  venue: string | null;
  joinUrl: string | null;
  description: string | null;
  cpdHours: number | null;
  memberPricePennies: number | null;
  publicPricePennies: number | null;
  published: boolean;
  capacity: number | null;
  /** Called off — no reminder should ever go out for it. */
  cancelled: boolean;
};

export async function loadEventForEmail(eventId: string): Promise<EventEmailContext | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db
    .select({
      id: events.id,
      title: events.title,
      slug: events.slug,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      format: events.format,
      venueId: events.venueId,
      joinUrl: events.joinUrl,
      description: events.description,
      cpdHours: events.cpdHours,
      memberPricePennies: events.memberPricePennies,
      publicPricePennies: events.publicPricePennies,
      published: events.published,
      capacity: events.capacity,
      cancelledAt: events.cancelledAt,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) return null;
  let venue: string | null = null;
  if (ev.venueId) {
    const [v] = await db.select({ name: venues.name, address: venues.address, city: venues.city, postcode: venues.postcode }).from(venues).where(eq(venues.id, ev.venueId)).limit(1);
    if (v) venue = venueLabel(v);
  }
  return {
    id: ev.id,
    title: ev.title,
    slug: ev.slug,
    startsAt: ev.startsAt,
    endsAt: ev.endsAt,
    format: ev.format,
    venue,
    joinUrl: ev.joinUrl,
    description: ev.description,
    cpdHours: ev.cpdHours,
    memberPricePennies: ev.memberPricePennies,
    publicPricePennies: ev.publicPricePennies,
    published: ev.published,
    capacity: ev.capacity,
    cancelled: ev.cancelledAt != null,
  };
}

/** Non-cancelled bookings for an event (a ticket row is a booking). */
async function ticketCount(eventId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));
  return row?.n ?? 0;
}

/** The reminders configured on an event, furthest-out first, with a derived
 *  status (incl. "paused" when the event is already full). Events (read). */
export async function listEventReminders(actor: Actor, eventId: string): Promise<EventReminderRow[]> {
  if (!UUID_RE.test(eventId)) return [];
  await assertEventAccess(actor, eventId, "read");
  const [ev] = await db.select({ capacity: events.capacity }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return [];
  const full = ev.capacity != null && (await ticketCount(eventId)) >= ev.capacity;
  // Only the 'book' reminders — the 'attend' reminder is a separate toggle (see
  // getEventReminderState), not one of the audience+offset rows listed here.
  const rows = await db
    .select()
    .from(eventReminders)
    .where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "book")))
    .orderBy(eventReminders.offsetDays);
  const now = Date.now();
  return rows
    .sort((a, b) => b.offsetDays - a.offsetDays)
    .map((r) => ({
      id: r.id,
      offsetDays: r.offsetDays,
      offsetLabel: reminderOffsetLabel(r.offsetDays),
      audienceKey: audienceKeyOf(r),
      audienceLabel: r.audienceLabel,
      sendAt: r.sendAt.toISOString(),
      sentAt: r.sentAt ? r.sentAt.toISOString() : null,
      recipientCount: r.recipientCount,
      status: r.sentAt ? "sent" : full ? "paused" : r.sendAt.getTime() < now ? "past" : "scheduled",
    }));
}

/** The attend reminder ("see you there") state for the editor toggle. */
export type AttendReminderState = {
  /** Is the attend reminder switched on (a row exists)? */
  enabled: boolean;
  status: "off" | "scheduled" | "past" | "sent";
  sendAt: string | null;
  sentAt: string | null;
  recipientCount: number;
  /** Tickets on the event (the rough "· N booked" count). */
  bookedCount: number;
  /** Sent → locked on (a record; can't be switched off). */
  locked: boolean;
};

async function attendReminderState(eventId: string): Promise<AttendReminderState> {
  const bookedCount = UUID_RE.test(eventId) ? await ticketCount(eventId) : 0;
  const [row] = UUID_RE.test(eventId)
    ? await db.select().from(eventReminders).where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "attend"))).limit(1)
    : [];
  if (!row) return { enabled: false, status: "off", sendAt: null, sentAt: null, recipientCount: 0, bookedCount, locked: false };
  const status: AttendReminderState["status"] = row.sentAt ? "sent" : row.sendAt.getTime() < Date.now() ? "past" : "scheduled";
  return { enabled: true, status, sendAt: row.sendAt.toISOString(), sentAt: row.sentAt ? row.sentAt.toISOString() : null, recipientCount: row.recipientCount, bookedCount, locked: !!row.sentAt };
}

/**
 * Will people who book this event be emailed the joining details THE DAY BEFORE?
 *
 * The attend reminder is seeded on but removable per event, so the public
 * panel's promise about it rests on this. Every booking also gets a
 * confirmation (services/payment-emails.ts) carrying the joining link where the
 * event has one. No actor: whether an event emails its attendees is not a
 * secret from the people attending it.
 */
export async function attendeesWillBeEmailed(eventId: string): Promise<boolean> {
  if (!UUID_RE.test(eventId)) return false;
  const [row] = await db
    .select({ id: eventReminders.id })
    .from(eventReminders)
    .where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "attend")))
    .limit(1);
  return !!row;
}

/** Everything the editor's reminders block needs in one call: the 'book' reminders,
 *  the event's start (so the add-form can derive "→ sends on …" live as an offset is
 *  picked, and warn when it resolves to the past), and the attend-reminder toggle state. */
export async function getEventReminderState(
  actor: Actor,
  eventId: string,
): Promise<{ eventStartsAt: string | null; reminders: EventReminderRow[]; attend: AttendReminderState }> {
  const reminders = await listEventReminders(actor, eventId);
  const attend = await attendReminderState(eventId);
  if (!UUID_RE.test(eventId)) return { eventStartsAt: null, reminders, attend };
  const [ev] = await db.select({ startsAt: events.startsAt }).from(events).where(eq(events.id, eventId)).limit(1);
  return { eventStartsAt: ev ? ev.startsAt.toISOString() : null, reminders, attend };
}

/** Switch the attend reminder on/off for an event. On → one 'attend' row (24h
 *  before); off → delete it (unless already sent — a sent reminder is a record and
 *  stays). Events (write). */
export async function setAttendReminder(actor: Actor, eventId: string, enabled: boolean): Promise<AttendReminderState> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Unknown event");
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db.select({ startsAt: events.startsAt, published: events.published }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) throw new ServiceError("not_found", "Unknown event");
  const [existing] = await db.select().from(eventReminders).where(and(eq(eventReminders.eventId, eventId), eq(eventReminders.kind, "attend"))).limit(1);
  if (enabled) {
    if (!existing) {
      const sendAt = reminderSendAt(ev.startsAt, ATTEND_OFFSET_DAYS);
      const [row] = await db
        .insert(eventReminders)
        .values({ eventId, kind: "attend", audienceViewId: null, audienceLabel: ATTEND_LABEL, offsetDays: ATTEND_OFFSET_DAYS, sendAt })
        .returning({ id: eventReminders.id });
      await scheduleIfReady(row!.id, sendAt, ev.published);
    }
  } else if (existing && !existing.sentAt) {
    await db.delete(eventReminders).where(eq(eventReminders.id, existing.id));
  }
  return attendReminderState(eventId);
}

/** Add a reminder to book to an event. Validates the offset + audience, computes
 *  the send time from the event start, and schedules it. Events (write) on this
 *  event, and Emails (write): see the note at the top of this file. */
export async function addEventReminder(actor: Actor, eventId: string, audienceKey: string, offsetDays: number): Promise<{ id: string }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Unknown event");
  await assertEventAccess(actor, eventId, "write");
  // Before the audience is read, so an Events admin or a Conference organiser
  // is refused whatever key they send, rather than told it is not on offer.
  assertCan(actor, "emails", "edit");
  if (!isReminderOffset(offsetDays)) throw new ServiceError("invalid", "Pick one of the offered reminder times.");
  const [ev] = await db.select({ startsAt: events.startsAt, published: events.published }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) throw new ServiceError("not_found", "Unknown event");

  // Resolve the audience against what this actor may target (pick only — no new
  // audiences), for the stored view id + a human label.
  const aud = (await listReminderAudiences(actor)).find((a) => a.key === audienceKey);
  if (!aud) throw new ServiceError("invalid", "Choose an audience for the reminder.");
  const audienceViewId = aud.key.slice("view:".length);

  const sendAt = reminderSendAt(ev.startsAt, offsetDays);
  const [row] = await db
    .insert(eventReminders)
    .values({ eventId, kind: "book", audienceViewId, audienceLabel: aud.name, offsetDays, sendAt })
    .returning({ id: eventReminders.id });
  await scheduleIfReady(row!.id, sendAt, ev.published);
  return { id: row!.id };
}

/** Schedule a reminder's job, but only when the event is published (and, as
 *  every scheduled email, the send time is still ahead). A draft event, or a
 *  send time already past (a 3-week reminder on an event 1 week out), stays
 *  pending: syncEventReminders reschedules it when the event is published or
 *  its date moves. There is no daily net under these. */
async function scheduleIfReady(reminderId: string, sendAt: Date, published: boolean): Promise<void> {
  if (published) await queueSend("event-reminder", reminderId, sendAt);
}

/** The system saved-view new events target by default. A deliberate, active
 *  audience — NOT a blanket "everyone" blast (which would include former members
 *  and non-contacts, and misuses "members" for ex-members). */
const DEFAULT_REMINDER_VIEW = "Active members";

/** Seed a brand-new event's default reminders — the attend reminder, and
 *  DEFAULT_REMINDER_OFFSETS to the "Active members" system view when `book`.
 *  No actor — createEvent has already gated events:write, and says whether its
 *  creator may add a reminder to book (`book`: Emails write, see the note at the
 *  top of this file). The offsets may fall in the past for the default +7-day
 *  placeholder date; they're recomputed when the organiser sets the real date,
 *  and are removable. If the system view is somehow absent, seed no reminder to
 *  book rather than error (a superadmin adds them by hand).
 *
 *  🛑 AN EVENTS ADMIN'S EVENT IS BORN WITHOUT THEM. Seeding them anyway would
 *  schedule, on every event they make, the email to "Active members" they may
 *  not choose. */
export async function createDefaultReminders(eventId: string, startsAt: Date, opts: { book: boolean }): Promise<void> {
  // Insert only — a new event is unpublished, so nothing is scheduled yet.
  // syncEventReminders enqueues them (with real send times) once the organiser
  // sets the date + publishes.

  // Attend reminder ON by default (24h before, to whoever's booked) — independent
  // of any audience view, so it's seeded regardless.
  await db.insert(eventReminders).values({ eventId, kind: "attend", audienceViewId: null, audienceLabel: ATTEND_LABEL, offsetDays: ATTEND_OFFSET_DAYS, sendAt: reminderSendAt(startsAt, ATTEND_OFFSET_DAYS) });

  // Book reminders (3wk + 3day) to the "Active members" system view. If that view
  // is somehow absent, skip them (a superadmin adds by hand) rather than error.
  if (!opts.book) return;
  const [view] = await db
    .select({ id: savedViews.id, name: savedViews.name })
    .from(savedViews)
    .where(and(eq(savedViews.name, DEFAULT_REMINDER_VIEW), eq(savedViews.scope, "system")))
    .limit(1);
  if (!view) return;
  for (const offsetDays of DEFAULT_REMINDER_OFFSETS) {
    const sendAt = reminderSendAt(startsAt, offsetDays);
    await db.insert(eventReminders).values({ eventId, kind: "book", audienceViewId: view.id, audienceLabel: view.name, offsetDays, sendAt });
  }
}

/** Remove a reminder. The queued job no-ops when the row is gone. Events (write):
 *  the event's own staff may stop a reminder to book they could not have added,
 *  because stopping one reaches nobody. */
export async function removeEventReminder(actor: Actor, id: string): Promise<{ ok: boolean }> {
  if (!UUID_RE.test(id)) return { ok: false };
  await assertReminderAccess(actor, id, "write");
  const rows = await db.delete(eventReminders).where(eq(eventReminders.id, id)).returning({ id: eventReminders.id });
  return { ok: rows.length > 0 };
}

/** Recompute send times for unsent reminders and (re)schedule the ready ones —
 *  called when an event's start moves OR it's published/unpublished. A fresh job
 *  is enqueued per ready reminder; stale jobs (old sendAt) no-op via the worker's
 *  guard. Only published events with a future send time get a job. Internal (no
 *  actor); called by updateEvent. */
export async function syncEventReminders(eventId: string): Promise<void> {
  const [ev] = await db.select({ startsAt: events.startsAt, published: events.published }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return;
  const rows = await db.select().from(eventReminders).where(and(eq(eventReminders.eventId, eventId), isNull(eventReminders.sentAt)));
  for (const r of rows) {
    const sendAt = reminderSendAt(ev.startsAt, r.offsetDays);
    if (sendAt.getTime() !== r.sendAt.getTime()) await db.update(eventReminders).set({ sendAt }).where(eq(eventReminders.id, r.id));
    await scheduleIfReady(r.id, sendAt, ev.published);
  }
}

/** The templated reminder email for an event — shared by the live send and the
 *  system-emails preview. `footerLinks` (category unsubscribe + manage prefs) is
 *  set for the live send, omitted for the preview sample. */
export function renderEventReminder(ev: EventEmailContext, footerLinks?: FooterLinks) {
  // Enough of the event in the email itself that a reader can decide whether it's
  // for them — description gist + when/where/CPD/cost — then "Find out more" (not
  // an assumed "Book"). The join link stays OUT: it's for people who've booked.
  const gist = excerpt(ev.description);
  const details: { label: string; value: string }[] = [
    { label: "Event", value: ev.title },
    { label: "When", value: eventWhen(ev.startsAt, ev.endsAt) },
    { label: "Where", value: ev.venue ?? "Online" },
  ];
  if (ev.cpdHours != null) details.push({ label: "CPD", value: hoursLabel(ev.cpdHours) });
  if (ev.memberPricePennies != null || ev.publicPricePennies != null) {
    details.push({ label: "Cost", value: priceLine(ev.memberPricePennies, ev.publicPricePennies) });
  }
  const nudge = "This event is coming up soon. Book your place now.";
  return detailsEmail({
    heading: "Reminder to book",
    message: gist ? `${nudge}\n\n${gist}` : nudge,
    details,
    detailsFirst: true,
    ctaLabel: "Find out more",
    ctaUrl: `${BASE_URL}/events/${ev.slug}`,
    footerLinks,
  });
}

/** The "see you there" reminder for people who've BOOKED — transactional, so NO
 *  unsubscribe footer. Carries the joining details: the venue address for
 *  in-person, the join link (as the CTA) for online/hybrid. */
export function renderAttendReminder(ev: EventEmailContext, personalJoinUrl?: string | null) {
  const online = ev.format === "online" || ev.format === "hybrid";
  // A personal (per-registrant) Zoom link wins over the shared one. The host, and
  // anyone booked before the meeting existed, falls back to the shared link.
  const join = personalJoinUrl || ev.joinUrl;
  const hasJoin = online && !!join;
  const details: { label: string; value: string }[] = [
    { label: "Event", value: ev.title },
    { label: "When", value: eventWhen(ev.startsAt, ev.endsAt) },
    { label: "Where", value: ev.venue ?? (online ? "Online" : "To be confirmed") },
  ];
  // Two things the member needs to know about a personal link, said plainly: it
  // identifies them (so don't pass it on), and it only works on one device at a
  // time — otherwise moving from laptop to phone mid-session reads as a fault.
  const message = personalJoinUrl
    ? "Hope to see you there.\n\nThe button below is your own personal joining link, so please don’t share it. It works on one device at a time: if you want to move from your computer to your phone, leave on the first before joining on the second."
    : "Hope to see you there.";
  return detailsEmail({
    heading: "Your upcoming event",
    message,
    details,
    detailsFirst: true,
    ctaLabel: hasJoin ? "Join online" : "View event details",
    ctaUrl: hasJoin ? join! : `${BASE_URL}/events/${ev.slug}`,
    // No footerLinks: transactional (an attendance reminder, not marketing).
  });
}

/** Each attendee's personal Zoom join link, keyed by person id — so the attend
 *  reminder can give everyone their own. Empty while Zoom is dormant. */
async function personalJoinUrls(eventId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ memberId: eventTickets.memberId, joinUrl: eventTickets.zoomJoinUrl })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));
  const byPerson = new Map<string, string>();
  for (const r of rows) if (r.memberId && r.joinUrl) byPerson.set(r.memberId, r.joinUrl);
  return byPerson;
}

/** Render the attend reminder for a REAL event — for the system-emails test send. */
export async function renderAttendReminderForEvent(eventId: string): Promise<{ html: string; text: string } | null> {
  const ev = await loadEventForEmail(eventId);
  return ev ? renderAttendReminder(ev) : null;
}

/** Everyone with a live ticket on the event, one per person. */
export async function eventBookedRecipients(eventId: string): Promise<{ id: string; email: string }[]> {
  // isNull(deletedAt): never email an erased person, even if their ticket remains.
  const booked = await db
    .select({ id: members.id, email: members.email })
    .from(eventTickets)
    .innerJoin(members, and(eq(members.id, eventTickets.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));
  return [...new Map(booked.map((r) => [r.id, r])).values()];
}

/** Who gets the attend reminder ("see you there"): everyone who's BOOKED (a
 *  ticket links a person). The speakers and hosts are not here: they get their
 *  own emails (services/event-speaker-emails.ts), and a host who also booked
 *  gets those, not this one as well (`runEventReminder` leaves them out).
 *  "Email all attendees" reaches more (`eventEveryone`,
 *  services/event-messages.ts). */
export async function eventAttendeeRecipients(eventId: string): Promise<{ id: string; email: string }[]> {
  return eventBookedRecipients(eventId);
}

type Headline = { one: string; many: string };

/** The office's notices for one send of an event email: one naming all those
 *  the do-not-email list refused, one all those not confirmed as sent. */
export function eventNotices(subject: string, once: string, refusedHeadline: Headline = { one: "An event email couldn’t be sent", many: "Event emails couldn’t be sent" }, unconfirmedHeadline: Headline = { one: "An event email is not confirmed as sent", many: "Event emails are not confirmed as sent" }) {
  const missed: Record<"refused" | "unconfirmed", MissedEmail[]> = { refused: [], unconfirmed: [] };
  return {
    onMissed: (why: "refused" | "unconfirmed" | "unsent", m: { id: string | null; email: string; name?: string }): void => {
      missed[why === "refused" ? "refused" : "unconfirmed"].push(m.id ? { memberId: m.id, subject, once } : { memberId: null, name: m.name ?? "", who: guestWho(m.email), subject, once });
    },
    tell: async (): Promise<void> => {
      await tellStaffMissed("refused", refusedHeadline, missed.refused);
      await tellStaffMissed("unconfirmed", unconfirmedHeadline, missed.unconfirmed);
    },
  };
}

/** Send one rendered email per recipient, SES-paced, logging each one SES
 *  accepted to the member's comms history: a row there is an email somebody
 *  received. Returns the count this run sent. Shared by the book/attend
 *  reminders and both event notes (to attendees, and to speakers and hosts).
 *
 *  A recipient with a null `id` is a free-text GUEST SPEAKER: an address with
 *  no person record. They are sent to exactly like anyone else and leave no
 *  comms row, because that history hangs off a record and they have none. */
export async function deliverEventEmail<R extends { id: string | null; email: string }>(opts: {
  recipients: R[];
  subject: string;
  render: (m: R) => RenderedEmail;
  /** member_communications.kind — 'event-reminder' | 'event-attend-reminder' |
   *  'event-message' | 'event-speaker-note'. */
  kind: string;
  /** member_communications.sent_by — "system" for automated, the actor id for a manual send. */
  sentBy: string;
  /**
   * The once-only key, for a send a job can run twice (a scheduled reminder):
   * stored as each comms row's `external_ref`, which is unique per member, so
   * a pg-boss retry or a restart mid-send passes over everyone the first run
   * reached. Omitted for a note sent once from a button.
   */
  onceKey?: string;
  /** Files sent with every message: the organisers' feedback report. */
  attachments?: EmailAttachment[];
  /** Told of each recipient who may not have had it: refused by the
   *  do-not-email list, or not confirmed as sent (`eventNotices`). */
  onMissed?: (why: "refused" | "unconfirmed" | "unsent", m: R) => void;
  /** A one-off email (a speaker's or host's): tell of one that certainly did
   *  not leave too (`unsent`). */
  oneOff?: boolean;
  /** A job's send to many: stop when SES stops taking them, and hand back those
   *  not sent to, for a later go. */
  onUnreached?: (rest: R[]) => void;
}): Promise<number> {
  // 🛑 THE KILL SWITCH, AS THE CAMPAIGN DRAIN HAS IT. Dormant, nothing can go,
  // so nothing is claimed, paced or attempted. Without this the sender paces
  // every skip at the floor rate (one a second: no keys, no account rate), and
  // a staff member clicking Send waits a second per recipient to be told 0.
  if (!isEmailConfigured()) return 0;
  /** Each recipient's comms row, so a send that did not go can take its row back. */
  const rows = new Map<R, string>();
  const release = async (m: R): Promise<void> => {
    const id = rows.get(m);
    if (id) await db.delete(memberCommunications).where(eq(memberCommunications.id, id));
  };
  // The same sender campaigns use: limited to 80% of the account's real rate, a
  // few in flight, a throttle retried rather than recorded as a member who never
  // got the email. services/bulk-send.ts carries the reasoning.
  const report = await bulkSend(opts.recipients, {
    ...(opts.onUnreached ? { stopAfterUnanswered: UNANSWERED_STOP } : {}),
    // 🛑 THE COMMS ROW IS THE CLAIM, written before the message leaves, and
    // taken back when nothing left: deleted on a failure (or a skip), so the
    // timeline holds only what SES accepted and a later run is not passed
    // over. With `onceKey` the insert is unique per member, and losing it
    // means another run has this person. A run that dies mid-call
    // keeps its claim, as `sendOnce` in payment-emails.ts does: one member who
    // might have missed it beats everyone getting two.
    claim: async (m) => {
      if (!m.id) return true; // a guest speaker: no record to log or claim on
      const [row] = await db
        .insert(memberCommunications)
        .values({ memberId: m.id, subject: opts.subject, body: WELCOME_UNCONFIRMED, channel: "email", kind: opts.kind, sentBy: opts.sentBy, externalRef: opts.onceKey ?? null })
        // Bare, as in payment-emails.ts: the only unique constraint is the
        // partial (member_id, external_ref) index.
        .onConflictDoNothing()
        .returning({ id: memberCommunications.id });
      if (!row) return false;
      rows.set(m, row.id);
      return true;
    },
    send: async (m) => {
      const rendered = opts.render(m);
      const res = await sendEmail({ to: m.email, subject: opts.subject, html: rendered.html, text: rendered.text, ...(opts.attachments ? { attachments: opts.attachments } : {}), ...(rendered.unsubscribeUrl ? { listUnsubscribe: rendered.unsubscribeUrl } : {}) });
      if (res.ok) {
        // The claim read "Not confirmed as sent." until now.
        const id = rows.get(m);
        if (id) await db.update(memberCommunications).set({ body: rendered.text }).where(eq(memberCommunications.id, id));
        void recordSystemEmailSend(opts.kind, sendWasHeld(res.withheld === true));
        return { ok: true, messageId: res.id };
      }
      if (res.reason === "not_configured") return { ok: false, reason: "not_configured" };
      // No deliverable address is this message's own problem for ever; anything
      // else carries the transport's own classification.
      if (res.reason === "no_recipients") return { ok: false, reason: "rejected", detail: "no deliverable address" };
      return { ok: false, reason: res.cause ?? "transient", ...(res.detail !== undefined ? { detail: res.detail } : {}), ...(res.neverLeft ? { neverLeft: true as const } : {}) };
    },
    onSkipped: release,
    onFailed: async (m, reason, detail, unconfirmed) => {
      console.warn(`event email (${opts.kind}): send ${reason} for ${m.id ? `member ${m.id}` : "a guest speaker"}${detail ? ` — ${detail}` : ""}`);
      // One that may have arrived keeps its claim, not confirmed.
      if (unconfirmed) return opts.onMissed?.("unconfirmed", m);
      await release(m);
      if (detail === SUPPRESSED_DETAIL) opts.onMissed?.("refused", m);
      else if (opts.oneOff) opts.onMissed?.("unsent", m);
    },
  });
  if (report.unreached.length > 0) opts.onUnreached?.(report.unreached);
  return report.sent;
}

/**
 * pg-boss worker: fire one reminder if it's still valid. Guards, in order:
 *  - row gone / already sent → no-op;
 *  - sendAt no longer matches the job's intended time (event moved) → stale, no-op;
 *  - event unpublished or already started → skip (mark sent, 0);
 * then it branches by KIND:
 *  - 'attend' (transactional): email everyone who's BOOKED — even when full,
 *    ignoring the marketing opt-out (they booked). "See you there" + joining details.
 *  - 'book' (marketing): skip if full; email the opted-in audience minus anyone who
 *    already holds a ticket. "Find out more".
 * Marks sentAt so it can't double-fire, with the count SES accepted: with email
 * off that is 0, and no member's timeline gains a row.
 */
/** Goes at a reminder SES is not taking, and the wait before the next, times
 *  the number of the one just made. */
const REMINDER_ATTEMPTS = 4;
const REMINDER_AGAIN_MS = 10 * 60_000;

export async function runEventReminder(reminderId: string, sendAtMs: number, again: import("./jobs.js").ReminderTry = {}): Promise<void> {
  const [r] = await db.select().from(eventReminders).where(eq(eventReminders.id, reminderId)).limit(1);
  if (!r || r.sentAt) return; // gone or already fired
  if (r.sendAt.getTime() !== sendAtMs) return; // rescheduled — this job is stale

  const ev = await loadEventForEmail(r.eventId);
  const markSent = (recipientCount: number) => db.update(eventReminders).set({ sentAt: new Date(), recipientCount }).where(eq(eventReminders.id, reminderId));

  if (!ev) return; // event deleted (cascade would remove the row anyway)
  const sentBefore = again.sentBefore ?? 0;
  // Begun by a later go: nothing more is sent, and staff are still told who was
  // never reached.
  const started = ev.startsAt.getTime() <= Date.now();
  if (!ev.published || ev.cancelled || (started && !again.attempt)) {
    await markSent(sentBefore); // draft / cancelled / past — nothing to send, but don't retry
    return;
  }

  // SES may stop taking them part way: the rest are a later job's, and after the
  // last go staff are told who was never reached.
  const attempt = again.attempt ?? 1;
  const unreached: { id: string | null; email: string }[] = [];
  const onUnreached = (rest: { id: string | null; email: string }[]) => void unreached.push(...rest);
  const finish = async (sent: number, subject: string) => {
    const total = sentBefore + sent;
    if (!started && unreached.length > 0 && attempt < REMINDER_ATTEMPTS) {
      const { enqueueScheduledEmail } = await import("./jobs.js");
      await enqueueScheduledEmail("event-reminder", reminderId, r.sendAt, { attempt: attempt + 1, sentBefore: total, startAfter: new Date(Date.now() + attempt * REMINDER_AGAIN_MS) });
      return;
    }
    const notices = eventNotices(subject, `event-reminder-unreached:${reminderId}`, undefined, { one: "An event reminder is not confirmed as sent", many: "Event reminders are not confirmed as sent" });
    // Those left untried include people an earlier go did reach.
    const reached = new Set(
      unreached.length === 0
        ? []
        : (await db.select({ memberId: memberCommunications.memberId }).from(memberCommunications).where(and(eq(memberCommunications.externalRef, `${r.kind === "attend" ? "event-attend-reminder" : "event-reminder"}:${reminderId}`), ne(memberCommunications.body, WELCOME_UNCONFIRMED)))).map((c) => c.memberId),
    );
    for (const m of unreached) if (!reached.has(m.id ?? "")) notices.onMissed("unsent", m);
    await notices.tell();
    await markSent(total);
  };

  if (r.kind === "attend") {
    // Transactional: the people who booked, regardless of capacity or marketing prefs.
    // Speakers and hosts who booked get their own day-before email instead.
    const { speakerAndHostIds } = await import("./event-speaker-emails.js");
    const theirs = await speakerAndHostIds(ev.id);
    const recipients = (await eventAttendeeRecipients(ev.id)).filter((r) => !theirs.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
    // Each person gets THEIR own Zoom link where we have one (the organiser/host
    // and pre-meeting bookings fall back to the shared link).
    const joinUrls = await personalJoinUrls(ev.id);
    const subject = `You’re booked: ${ev.title}`;
    const notices = eventNotices(subject, `event-attend-reminder:${reminderId}`, { one: "An event reminder couldn’t be sent", many: "Event reminders couldn’t be sent" }, { one: "An event reminder is not confirmed as sent", many: "Event reminders are not confirmed as sent" });
    if (started) {
      unreached.push(...recipients);
      await finish(0, subject);
      return;
    }
    let sent = 0;
    try {
      sent = await deliverEventEmail({
        onUnreached,
        recipients,
        subject,
        render: (m) => renderAttendReminder(ev, joinUrls.get(m.id) ?? null),
        kind: "event-attend-reminder",
        sentBy: "system",
        onceKey: `event-attend-reminder:${reminderId}`,
        onMissed: notices.onMissed,
      });
    } finally {
      await notices.tell();
      // Whatever happened to the attendees'.
      // The speakers and hosts' one email, the same day: its own ledger makes a
      // second run (or a person already sent it) a no-op.
      // Best-effort: a failure here must not stop the reminder being marked sent,
      // or the attendees would be sent theirs again.
      try {
        const { sendSpeakerDayBefore } = await import("./event-speaker-emails.js");
        await sendSpeakerDayBefore(ev.id);
      } catch (err) {
        console.warn(`event ${ev.id}: the speakers' day-before email was not sent`, err);
      }
    }
    await finish(sent, subject);
    return;
  }

  // Book (marketing): never nudge a full event; skip anyone already booked.
  const full = ev.capacity != null && (await ticketCount(ev.id)) >= ev.capacity;
  if (full && !started) {
    await markSent(sentBefore);
    return;
  }
  const audience = await audienceRecipientsFor({ viewId: r.audienceViewId }, REMINDER_CATEGORY);
  const booked = new Set(
    (await db.select({ memberId: eventTickets.memberId }).from(eventTickets).where(and(eq(eventTickets.eventId, ev.id), isNull(eventTickets.cancelledAt)))).map((t) => t.memberId).filter((id): id is string => id != null),
  );
  const recipients = audience.filter((m) => !booked.has(m.id)).sort((a, b) => a.id.localeCompare(b.id));
  if (started) {
    unreached.push(...recipients);
    await finish(0, `Reminder: ${ev.title}`);
    return;
  }
  const sent = await deliverEventEmail({
    onUnreached,
    recipients,
    subject: `Reminder: ${ev.title}`,
    render: (m) => renderEventReminder(ev, marketingFooterLinks(m.id, REMINDER_CATEGORY)),
    kind: "event-reminder",
    sentBy: "system",
    onceKey: `event-reminder:${reminderId}`,
  });
  await finish(sent, `Reminder: ${ev.title}`);
}

/** Render the reminder email for a REAL event — for a test send / richer preview
 *  than the static sample. No footer links (it's a test). Null if unknown. The
 *  caller gates access. */
export async function renderEventReminderForEvent(eventId: string): Promise<{ html: string; text: string } | null> {
  const ev = await loadEventForEmail(eventId);
  return ev ? renderEventReminder(ev) : null;
}

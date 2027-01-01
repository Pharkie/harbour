import { createHash } from "node:crypto";

import { and, asc, count, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, eventPeople, events, eventTickets, eventTicketTypes, members, venues } from "../db/schema/index.js";
import { isEventHost } from "./event-organisers.js";
import { unpublishBuyersLine } from "../lib/recording-sale.js";
import { limitAboveTotal } from "../lib/event-capacity.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { type EventPersonRole } from "../lib/event-people.js";
import { eventHasPassed, eventSaleOver } from "../lib/event-attendance.js";
import { descriptionToHtml, isRichDescription } from "../lib/event-description.js";
import { SPEAKER_EMAIL_MISSING_UNNAMED, speakerEmailErrors, speakerEmailMissing } from "../lib/event-speakers.js";
import { keyHides } from "../lib/api-key-grants.js";
import { baseUrl } from "../lib/env.js";
import { EVENT_CATEGORY_LABEL, fullDate, isEventCategory, londonLocalToUtc, venueLabel } from "../lib/format.js";
import { sanitizeRichTextHtml } from "../lib/html-sanitize.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { roleCan } from "../lib/capabilities.js";
import { asCompared, assertSpansShown, assertVisible, keyWords, linksIn, lookalikesIn, phonesIn, QUOTED, type TextChange } from "./agent-changes.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertTicketAccess } from "./event-access.js";

// EVENTS' HELD WRITES THROUGH A KEY (phase 3a): changing an event that is on
// the site (`change_live_event`), cancelling one booking (`cancel_booking`)
// and emailing the people on an event (`message_attendees`). Built as
// people's and the website's are (services/agent-people-changes.ts):
//
//   assert…   the event screen's own gate (services/event-access.ts, Events at
//             Edit on this event), then everything that would refuse the act,
//             run before the hold (services/agent-events-holds.ts `check`) and
//             again when it runs;
//   …Subject  what the owner reads, from Harbour's own records, with a
//             SNAPSHOT of what it was asked about, so a change in between
//             voids the yes;
//   …ForKey   the act itself, through the service the event screen calls
//             (`updateEvent`, `cancelTicket`, `sendEventMessage`,
//             `sendSpeakerNote`), as the key's actor, filed "via key".
//
// 🛑 A KEY NEVER ADDS AN ORGANISER (risk 4). Every organiser of an event is
// sent each enquiry the public makes about it through its page, with the
// enquirer's name, address and message, and its notes and reminders: being
// one is standing access to other people's personal data. A key may take one
// off or reorder them, held; adding one is done on the event's page, signed in.
//
// 🛑 A KEY NAMES SPEAKERS AND HOSTS FROM PEOPLE ONLY, never a guest speaker
// (whose name and address are typed on the event's page, signed in). That is
// no bar on an address of the key's choosing: a key may add a person
// (`create_person`, ordinary) at any address and name them here, and a
// public sign-up is a person too, whose owner renames themself at will. So
// the card says, for each person added, who made their record and when, and
// flags a name that mixes alphabets; the owner decides with that in front of
// them. A member linked to the event as a guest speaker is a guest here, and
// changed in Harbour.
//
// 🛑 WHAT A BOOKER TYPED REACHES THE CARD ONLY AS THEIRS. A guest's name and a
// booking's reason are quoted through `keyWords` and said to be theirs, so no
// booking can put words on the owner's card that read as Harbour's.

export const digest = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const present = (facts: (string | null | undefined | false)[]): string => facts.filter((f): f is string => Boolean(f)).join(". ");
export const eventInHarbour = (id: string): string => `${baseUrl()}/admin/events/${id}`;
export const quote = (s: string | null | undefined): string => `“${keyWords(s ?? "")}”`;
const NO_EVENT = "No such event.";

/** Plain words a key writes that go out as the Society's: none hidden, no
 *  word mixing alphabets and, unless `links`, no link or web address, that
 *  the words had not before; with `phones`, no new phone number either (a
 *  reason in an email the Society sends: "call … for your refund" is a lure).
 *  Each is compared by what it is, not by how many there are, so a key can't
 *  swap one link or lookalike for another. */
export function assertPlain(field: string, before: string, text: string, where: string, opts: { links?: boolean; phones?: boolean } = {}): void {
  assertVisible(field, before, text);
  const added = (found: (t: string) => Set<string>) => {
    const had = found(before);
    return [...found(text)].some((x) => !had.has(x));
  };
  if (!opts.links && added(linksIn)) throw new ServiceError("invalid", `A key can't put a link or web address in the ${field}: ${where}.`);
  if (added(lookalikesIn)) throw new ServiceError("invalid", `A key can't put a word that mixes alphabets, or one in punycode, in the ${field}: ${where}.`);
  if (opts.phones && added(phonesIn)) throw new ServiceError("invalid", `A key can't put a phone number in the ${field}: ${where}.`);
}

/** The words of a reason, or null. */
const reasonOf = (body: Record<string, unknown>): string | null => (typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null);

// ── Changing an event on the site ────────────────────────────────────────────

/** The fields a key may change on a live event, by the tool's argument and the
 *  `EventUpdate` field it sets. Ticket types and prices, pictures, files,
 *  links, the join link, who may book and guest speakers stay in Harbour. */
export const LIVE_EVENT_FIELD = {
  title: "title",
  category: "category",
  description: "description",
  starts_at: "startsAtLocal",
  ends_at: "endsAtLocal",
  format: "format",
  venue_id: "venueId",
  online_platform: "onlinePlatform",
  capacity: "capacity",
  recording_available: "recordingAvailable",
  catered: "catered",
  asks_dietary: "asksDietary",
  cpd_hours: "cpdHours",
  contact_form_enabled: "contactFormEnabled",
  booking_open: "bookingOpen",
} as const;
type LiveArg = keyof typeof LIVE_EVENT_FIELD;
const LIVE_ARGS = Object.keys(LIVE_EVENT_FIELD) as LiveArg[];

const FIELD_NAME: Record<LiveArg, string> = {
  title: "title",
  category: "category",
  description: "description",
  starts_at: "start",
  ends_at: "end",
  format: "setting",
  venue_id: "venue",
  online_platform: "online platform",
  capacity: "places",
  recording_available: "recording",
  catered: "catering",
  asks_dietary: "dietary question",
  cpd_hours: "CPD hours",
  contact_form_enabled: "enquiry form",
  booking_open: "booking",
};

type LiveRow = typeof events.$inferSelect;
type PersonOn = { memberId: string; role: EventPersonRole };
type Named = { id: string; name: string; email: string };

async function liveRow(id: string): Promise<LiveRow | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db.select().from(events).where(eq(events.id, id)).limit(1);
  return row ?? null;
}

const local = (d: Date | null): string => {
  if (!d) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
};

/** The description as `updateEvent` stores it. */
const storedDescription = (s: string): string => (isRichDescription(s) ? sanitizeRichTextHtml(s) : s);

/**
 * A description as it is compared and shown to the owner: as the key reads it
 * (get_event gives `descriptionToHtml`, so legacy plain text comes as `<p>`s)
 * and as the sanitiser would store it, with the white space HTML doesn't show
 * made one space (none beside a line break). Both sides go through it, so a
 * legacy plain-text or WordPress `<br>` description sent back as read, with
 * one word changed, is that one change. A `<pre>` keeps its spaces.
 */
const comparedDescription = (s: string): string => {
  const html = storedDescription(descriptionToHtml(s));
  return /<pre[\s>]/i.test(html) ? html : html.replace(/\s+/g, " ").replace(/ ?(<br ?\/?>) ?/g, "$1").trim();
};

/** Each asked field as the event holds it now and as the call would leave it,
 *  in the form it is stored, only where they differ. */
function fieldChanges(row: LiveRow, body: Record<string, unknown>): { arg: LiveArg; before: unknown; after: unknown }[] {
  const now: Record<LiveArg, unknown> = {
    title: row.title,
    category: row.category ?? "",
    description: comparedDescription(row.description ?? ""),
    starts_at: local(row.startsAt),
    ends_at: local(row.endsAt),
    format: row.format,
    venue_id: row.venueId,
    online_platform: row.onlinePlatform,
    capacity: row.capacity,
    recording_available: row.recordingAvailable,
    catered: row.catered,
    asks_dietary: row.asksDietary,
    cpd_hours: row.cpdHours,
    contact_form_enabled: row.contactFormEnabled,
    booking_open: row.bookingOpen,
  };
  const asked = (arg: LiveArg, v: unknown): unknown => {
    if (arg === "title" && typeof v === "string") return v.trim();
    if (arg === "description" && typeof v === "string") return comparedDescription(v);
    if (arg === "category" && typeof v === "string") return v.trim();
    if (arg === "cpd_hours") return typeof v === "number" && v > 0 ? v : null;
    return v;
  };
  return LIVE_ARGS.filter((a) => body[a] !== undefined)
    .map((arg) => ({ arg, before: now[arg], after: asked(arg, body[arg]) }))
    .filter((c) => (c.arg === "description" ? asCompared(String(c.before)) !== asCompared(String(c.after)) : JSON.stringify(c.before) !== JSON.stringify(c.after)));
}

async function organisersOf(eventId: string): Promise<Named[]> {
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventPeople.eventId, eventId), isEventHost))
    .orderBy(asc(eventPeople.hostPosition), asc(eventPeople.position));
  return rows.map((r) => ({ id: r.id, name: nameOf(r), email: r.email }));
}

export async function peopleOn(eventId: string): Promise<(PersonOn & Named & { shownName: string | null })[]> {
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email, role: eventPeople.role, shownName: eventPeople.shownName })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    // The member links only: a guest speaker with a person (`name` set) is
    // kept by the event's save whatever the list says (`setEventPeople`).
    .where(and(eq(eventPeople.eventId, eventId), isNull(eventPeople.name), eq(eventPeople.role, "speaker")))
    .orderBy(asc(eventPeople.position));
  return rows.map((r) => ({ id: r.id, memberId: r.id, name: nameOf(r), email: r.email, role: r.role, shownName: r.shownName }));
}

/** The people among `ids` linked to this event as guest speakers. */
async function guestsAmong(eventId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: eventPeople.memberId }).from(eventPeople).where(and(eq(eventPeople.eventId, eventId), inArray(eventPeople.memberId, ids), isNotNull(eventPeople.name)));
  return new Set(rows.map((r) => r.id));
}

/** Who made a person's record and when, from the trail: staff, signed in or
 *  with a key, or neither (a sign-up from the site, a booking, an import). */
export async function madeBy(ids: string[]): Promise<Map<string, { at: Date; by: string | null }>> {
  if (ids.length === 0) return new Map();
  const [people, made] = await Promise.all([
    db.select({ id: members.id, createdAt: members.createdAt }).from(members).where(inArray(members.id, ids)),
    db.select({ id: auditLog.subjectId, by: auditLog.actorLabel }).from(auditLog).where(and(eq(auditLog.action, "member.created"), inArray(auditLog.subjectId, ids))),
  ]);
  const by = new Map(made.map((m) => [m.id, m.by]));
  return new Map(people.map((p) => [p.id, { at: p.createdAt, by: by.get(p.id) ?? null }]));
}

/** "added 3 Nov 2026 by Jane Smith via key Claude", or "added … from the site
 *  or an import, not by staff". */
export const madeLine = (m: { at: Date; by: string | null } | undefined): string =>
  !m ? "" : m.by ? `, a record added ${fullDate(m.at)} by ${keyWords(m.by)}` : `, a record added ${fullDate(m.at)} from the site or an import, not by staff`;

async function namedPeople(ids: string[]): Promise<Map<string, Named>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email })
    .from(members)
    .where(and(inArray(members.id, ids), isNull(members.deletedAt)));
  return new Map(rows.map((r) => [r.id, { id: r.id, name: nameOf(r), email: r.email }]));
}

/** The organisers a call asks for, in order, or undefined when it names none. */
const organiserIdsOf = (body: Record<string, unknown>): string[] | undefined => (Array.isArray(body.organiser_ids) ? [...new Set(body.organiser_ids.filter((x): x is string => typeof x === "string"))] : undefined);

/** The speakers a call asks for, in order, or undefined. */
function speakersOf(body: Record<string, unknown>): PersonOn[] | undefined {
  if (!Array.isArray(body.speakers)) return undefined;
  const seen = new Set<string>();
  const out: PersonOn[] = [];
  for (const raw of body.speakers as unknown[]) {
    const s = raw as { person_id?: unknown; role?: unknown } | null;
    if (!s || typeof s.person_id !== "string" || seen.has(s.person_id)) continue;
    seen.add(s.person_id);
    // Hosts are the event's Hosts list (organiser_ids): a key never adds one.
    if (s.role === "host") throw new ServiceError("forbidden", "A key can't add a host: hosts are sent every enquiry the public makes about the event. Add them on the event's page in Harbour, signed in. A key can take hosts off or reorder them with organiser_ids.");
    out.push({ memberId: s.person_id, role: "speaker" });
  }
  return out;
}

/**
 * A dietary answer and an attendance mark sit on a person's row for the event,
 * which goes when they are neither speaker nor host, and Undo could not put
 * them back without copying a dietary answer into its record: a change that
 * would delete either is refused. `speakers` and `hosts` are the lists as the
 * change leaves them; one left out stays as it is.
 *
 * A host who doesn't speak and is left out of `hosts` loses the row even when
 * `speakers` names them: the hosts are saved first, then the speakers make a
 * blank one.
 */
async function assertKeepsAnswers(id: string, after: { speakers?: string[]; hosts?: string[] }): Promise<void> {
  const rows = await db
    .select({ memberId: eventPeople.memberId, role: eventPeople.role, billed: eventPeople.name, isHost: eventPeople.isHost })
    .from(eventPeople)
    .where(and(eq(eventPeople.eventId, id), or(isNotNull(eventPeople.dietaryRequirements), isNotNull(eventPeople.attended))));
  const lost = rows.find((r) => {
    const speaks = r.billed !== null || (after.speakers ? after.speakers.includes(r.memberId) : r.role === "speaker");
    const hosts = after.hosts ? after.hosts.includes(r.memberId) : r.isHost || r.role === "host";
    return (!speaks && !hosts) || (r.isHost && r.role === "host" && r.billed === null && !hosts);
  });
  if (lost) {
    throw new ServiceError("invalid", `This would take off somebody (person_id ${lost.memberId}) who has a dietary answer or an attendance mark for this event, which would be deleted for good. Take them off on the event's page in Harbour: ${eventInHarbour(id)}`);
  }
}

/**
 * The speakers a call asks for, checked against the event as it is, or
 * undefined when it names none: `change_live_event` and, on a draft,
 * `update_event_draft`. People on file only, each once, no host and no guest
 * speaker. Whoever is named counts toward the key's people for the hour.
 */
export async function planSpeakers(actor: Actor, id: string, body: Record<string, unknown>, hosts?: string[]): Promise<{ before: (PersonOn & Named)[]; after: PersonOn[]; added: string[]; changed: boolean } | undefined> {
  await assertEventAccess(actor, id, "write");
  const wanted = speakersOf(body);
  if (!wanted) return undefined;
  const { MAX_EVENT_PEOPLE } = await import("./event-people.js");
  if (wanted.length > MAX_EVENT_PEOPLE) throw new ServiceError("invalid", `An event names at most ${MAX_EVENT_PEOPLE} speakers and hosts.`);
  if (wanted.some((s) => !UUID_RE.test(s.memberId))) throw new ServiceError("not_found", "No such person.");
  const known = await namedPeople(wanted.map((s) => s.memberId));
  if (wanted.some((s) => !known.has(s.memberId))) throw new ServiceError("not_found", "One of the speakers isn't on file in Harbour: find them with search_people.");
  if ((await guestsAmong(id, wanted.map((s) => s.memberId))).size > 0) {
    throw new ServiceError("invalid", `One of them is on this event as a guest speaker. Guest speakers are changed on the event's page in Harbour: ${eventInHarbour(id)}`);
  }
  await assertKeepsAnswers(id, { speakers: wanted.map((s) => s.memberId), hosts });
  const before = await peopleOn(id);
  const had = new Set(before.map((p) => p.memberId));
  const added = wanted.map((s) => s.memberId).filter((m) => !had.has(m));
  const changed = !sameList(before.map((p) => ({ memberId: p.memberId, role: p.role })), wanted);
  // Who they are is read: they count toward the key's people for the hour.
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, wanted.map((s) => s.memberId));
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
  return { before, after: wanted, added, changed };
}

/** Whether the call takes the event off the site. */
const takesOff = (body: Record<string, unknown>): boolean => body.on_site === false;

export type LiveEventPlan = {
  row: LiveRow;
  changes: ReturnType<typeof fieldChanges>;
  organisers: { before: Named[]; after: string[] } | null;
  speakers: { before: (PersonOn & Named)[]; after: PersonOn[] } | null;
  off: boolean;
};

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * May `actor` change this event on the site, as asked? Events at Edit on it
 * first, as its page. Then an event on the site and not cancelled (a draft is
 * `update_event_draft`'s), at least one thing asked that differs from what it
 * is now, and each refused as the event's save would refuse it, before the
 * hold. A key adds no organiser (above) and no one not on file.
 */
export async function assertLiveEventChange(actor: Actor, id: string, body: Record<string, unknown>): Promise<LiveEventPlan> {
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", NO_EVENT);
  await assertEventAccess(actor, id, "write");
  const row = await liveRow(id);
  if (!row) throw new ServiceError("not_found", NO_EVENT);
  const inHarbour = `change it on the event's page in Harbour: ${eventInHarbour(id)}`;
  if (row.cancelledAt) throw new ServiceError("invalid", "This event is cancelled, so it can't be changed with an API key.");
  if (!row.published) throw new ServiceError("invalid", `This event is not on the site. A draft is changed with update_event_draft; one taken off the site is changed in Harbour: ${eventInHarbour(id)}`);
  if (body.on_site !== undefined && body.on_site !== false) throw new ServiceError("invalid", "This event is on the site already: on_site false takes it off.");

  const changes = fieldChanges(row, body);
  for (const c of changes) {
    if (c.arg === "title" || c.arg === "description") {
      const before = String(c.before ?? "");
      const after = String(c.after ?? "");
      if (c.arg === "title" && !after) throw new ServiceError("invalid", "Give the event a title.");
      assertPlain(FIELD_NAME[c.arg], before, after, inHarbour, { links: c.arg === "description" });
    }
  }
  assertSpansShown("event", textChangesOf(changes), `Split it into smaller changes, or ${inHarbour}`);
  const asked = (arg: LiveArg) => changes.find((c) => c.arg === arg);

  // Refused as `updateEvent` refuses them, before the hold.
  const category = asked("category");
  if (category) {
    const slug = String(category.after);
    if (!roleCan(actor, "events", "write") && slug !== CONFERENCE_CATEGORY) throw new ServiceError("forbidden", "A conference stays a conference.");
    if (slug !== "" && !isEventCategory(slug)) throw new ServiceError("invalid", `Unknown event category “${keyWords(slug)}”. One of ${Object.keys(EVENT_CATEGORY_LABEL).join(", ")}.`);
  }
  const venue = asked("venue_id");
  const format = String(asked("format")?.after ?? row.format);
  // An online event has no venue: the save would drop it, not move it.
  if (venue && venue.after && format === "online") throw new ServiceError("invalid", "An online event has no venue. Make it in person or hybrid to give it one.");
  if (venue && venue.after) {
    const [v] = await db.select().from(venues).where(eq(venues.id, String(venue.after))).limit(1);
    if (!v) throw new ServiceError("invalid", "No such venue: find one with find_venues.");
    // A venue a key may have added itself (`create_venue`): its words go on
    // the event's page as the Society's.
    assertPlain("venue", "", venueLabel(v), inHarbour);
  }
  // Asking for dietary needs is only ever on for a catered event.
  if (asked("asks_dietary")?.after === true && !(asked("catered") ? asked("catered")!.after : row.catered)) {
    throw new ServiceError("invalid", "Only a catered event asks for dietary needs: turn catering on too.");
  }
  const capacity = asked("capacity");
  if (capacity) {
    const types = await db.select({ label: eventTicketTypes.label, maxPlaces: eventTicketTypes.maxPlaces }).from(eventTicketTypes).where(eq(eventTicketTypes.eventId, id));
    const over = limitAboveTotal(types, capacity.after as number | null);
    if (over) throw new ServiceError("invalid", `${keyWords(over.label)} can’t have more than the event’s ${String(capacity.after)} places. Change the ticket type in Harbour: ${eventInHarbour(id)}`);
  }
  const startsAt = asked("starts_at") ? londonLocalToUtc(String(asked("starts_at")!.after)) : row.startsAt;
  const endsAt = asked("ends_at") ? (asked("ends_at")!.after ? londonLocalToUtc(String(asked("ends_at")!.after)) : null) : row.endsAt;
  if (endsAt && endsAt.getTime() < startsAt.getTime()) throw new ServiceError("invalid", "The event can't end before it starts.");
  // 🛑 NEW TIMES MOVE ITS EMAILS: a start moves its reminders, and a start or
  // an end moves the feedback email. One brought within a day is Harbour's
  // alone (services/agent-soon-email.ts).
  if ((asked("starts_at") || asked("ends_at")) && !takesOff(body)) {
    const { assertNoSoonEmail, feedbackTime, reminderTimes } = await import("./agent-soon-email.js");
    const feedback = await feedbackTime(id, { startsAt, endsAt });
    assertNoSoonEmail([...(asked("starts_at") ? await reminderTimes(id, startsAt) : []), ...(feedback ? [feedback] : [])], "Events, on the event");
  }
  if (asked("starts_at") || asked("ends_at")) {
    const problems = speakerEmailErrors(row.speakers ?? [], row.speakers ?? [], { ended: eventHasPassed({ startsAt, endsAt }, new Date()) });
    if (problems.size > 0) throw new ServiceError("invalid", keyHides(actor, "basic") ? SPEAKER_EMAIL_MISSING_UNNAMED : `${[...problems.values()][0]!} Add it on the event's page in Harbour: ${eventInHarbour(id)}`);
  }
  // Booking closes when the event ends (get_event's booking_open is false
  // from then on), whatever the stored switch says, so this is the reason
  // even when the switch is on already.
  if (body.booking_open === true && eventSaleOver({ startsAt, endsAt }, new Date())) {
    throw new ServiceError("invalid", "This event is over, so booking can't open.");
  }
  if (asked("booking_open")?.after === true) {
    const [types] = await db.select({ n: count() }).from(eventTicketTypes).where(eq(eventTicketTypes.eventId, id));
    if (Number(types?.n ?? 0) === 0) throw new ServiceError("invalid", `This event has no ticket types, so nobody could book it. Add them in Harbour: ${eventInHarbour(id)}`);
  }

  // Organisers: only ever fewer, or the same in another order.
  let organisers: LiveEventPlan["organisers"] = null;
  const wantedOrganisers = organiserIdsOf(body);
  if (wantedOrganisers) {
    const before = await organisersOf(id);
    const had = new Set(before.map((o) => o.id));
    if (wantedOrganisers.some((o) => !had.has(o))) {
      throw new ServiceError(
        "forbidden",
        `A key can't add an organiser: an event's organisers are sent every enquiry the public makes about it, with the enquirer's name, address and message. Add them on the event's page in Harbour, signed in: ${eventInHarbour(id)}`,
      );
    }
    if (!sameList(before.map((o) => o.id), wantedOrganisers)) organisers = { before, after: wantedOrganisers };
  }

  const programme = await planSpeakers(actor, id, body, wantedOrganisers);
  if (!programme && wantedOrganisers) await assertKeepsAnswers(id, { hosts: wantedOrganisers });
  const speakers: LiveEventPlan["speakers"] = programme?.changed ? { before: programme.before, after: programme.after } : null;
  const added = programme?.added ?? [];

  // 🛑 A SAVE THAT CARRIES THE PROGRAMME SENDS THE BRIEFINGS of anyone on the
  // event who has not had theirs (an addition, or somebody a failed send
  // missed), leaving the key's owner no time to read the change first:
  // Harbour's alone (agent-soon-email.ts). A reorder or a removal included.
  if ((organisers || speakers) && row.published) {
    const { assertNoSoonEmail, briefingTimes } = await import("./agent-soon-email.js");
    assertNoSoonEmail(await briefingTimes(id, { members: added }), "Events, on the event");
  }

  const off = takesOff(body);
  // The event page's Unpublish says how many bought the recording; a key can't
  // answer it, so that is done there.
  if (off) {
    const { recordingBuyerCount } = await import("./event-recording-sales.js");
    const buyers = await recordingBuyerCount(id);
    if (buyers > 0) throw new ServiceError("invalid", `${unpublishBuyersLine(buyers)} Unpublish it on the event's page in Harbour: ${eventInHarbour(id)}`);
  }
  if (changes.length === 0 && !organisers && !speakers && !off) throw new ServiceError("invalid", "Name at least one thing to change, different from what the event has now.");
  return { row, changes, organisers, speakers, off };
}

/** The fields whose words a change shows place by place (`textChangeShown`). */
const TEXT_ARGS: ReadonlySet<LiveArg> = new Set(["title", "description"]);
const textChangesOf = (changes: LiveEventPlan["changes"]): TextChange[] =>
  changes.filter((c) => TEXT_ARGS.has(c.arg)).map((c) => ({ field: FIELD_NAME[c.arg], before: String(c.before ?? ""), after: String(c.after ?? "") }));

/** Change it, as the owner allowed: the event page's own save (`updateEvent`),
 *  which files "Took an event off the site" itself; every other change is
 *  filed "Changed an event on the site" via the key. */
export async function changeLiveEventForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ id: string; title: string; changed: string[]; on_site: boolean }> {
  const plan = await assertLiveEventChange(actor, id, body);
  const input: Record<string, unknown> = {};
  for (const c of plan.changes) input[LIVE_EVENT_FIELD[c.arg]] = body[c.arg];
  if (plan.organisers) input.organisers = plan.organisers.after;
  if (plan.speakers) input.people = plan.speakers.after.map((s) => ({ memberId: s.memberId, role: s.role }));
  if (plan.off) input.published = false;
  const { updateEvent } = await import("./events.js");
  const saved = await updateEvent(actor, id, input);
  if (!saved) throw new ServiceError("not_found", NO_EVENT);
  if (plan.speakers) {
    const had = new Set(plan.speakers.before.map((p) => p.memberId));
    const { fillFromPastGuest } = await import("./event-people.js");
    await fillFromPastGuest(actor, plan.speakers.after.map((p) => p.memberId).filter((m) => !had.has(m)));
  }
  const changed = [...plan.changes.map((c) => c.arg as string), ...(plan.organisers ? ["organiser_ids"] : []), ...(plan.speakers ? ["speakers"] : [])];
  if (changed.length > 0) {
    const { recordAudit } = await import("./audit.js");
    await recordAudit({ actor, action: "event.changed", subjectLabel: saved.title, detail: { eventId: id, fields: changed } });
  }
  return { id, title: saved.title, changed: [...changed, ...(plan.off ? ["on_site"] : [])], on_site: !plan.off };
}

// ── Cancelling one booking ───────────────────────────────────────────────────

async function bookingOf(ticketId: string) {
  if (!UUID_RE.test(ticketId)) return null;
  const [t] = await db
    .select({
      id: eventTickets.id,
      eventId: eventTickets.eventId,
      memberId: eventTickets.memberId,
      attendeeName: eventTickets.attendeeName,
      attendeeEmail: eventTickets.attendeeEmail,
      ticketType: eventTickets.ticketType,
      pricePennies: eventTickets.pricePennies,
      cancelledAt: eventTickets.cancelledAt,
      contributionId: eventTickets.contributionId,
    })
    .from(eventTickets)
    .where(eq(eventTickets.id, ticketId))
    .limit(1);
  return t ?? null;
}
type Booking = NonNullable<Awaited<ReturnType<typeof bookingOf>>>;

/**
 * May `actor` cancel this booking, as asked? Events at Edit on its event, as
 * the attendee list's Cancel booking. Then a booking still standing on an
 * event not cancelled, and a reason, if one is given, the owner can read as it
 * will be emailed: short, plain, with no link. Whoever holds it is counted as
 * read.
 */
export async function assertBookingCancel(actor: Actor, ticketId: string, body: Record<string, unknown>): Promise<{ booking: Booking; reason: string | null }> {
  if (!UUID_RE.test(ticketId)) throw new ServiceError("not_found", "No such booking.");
  await assertTicketAccess(actor, ticketId, "write");
  const booking = await bookingOf(ticketId);
  if (!booking) throw new ServiceError("not_found", "No such booking.");
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, [booking.memberId ?? `ticket:${booking.id}`]);
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
  if (booking.cancelledAt) throw new ServiceError("invalid", "This booking is already cancelled.");
  const [ev] = await db.select({ cancelledAt: events.cancelledAt }).from(events).where(eq(events.id, booking.eventId)).limit(1);
  if (ev?.cancelledAt) throw new ServiceError("invalid", "This event is cancelled, and its bookings with it.");
  const reason = reasonOf(body);
  if (reason) {
    const where = `cancel it in Harbour: ${eventInHarbour(booking.eventId)}`;
    assertPlain("reason", "", reason, where, { phones: true });
    if (reason.length > QUOTED) throw new ServiceError("invalid", `The reason is too long to show in full: ${QUOTED} characters at most, or ${where}.`);
  }
  return { booking, reason };
}

/** Cancel it, as the owner allowed: the attendee list's own Cancel booking
 *  (`cancelTicket`), which refunds and emails them (its refund files "Payment
 *  refunded"), filed "Cancelled a booking" via the key. */
export async function cancelBookingForKey(actor: Actor, ticketId: string, body: Record<string, unknown>): Promise<{ id: string; event_id: string; emailed: boolean; refunded: boolean; refund_failed: boolean; refund_unconfirmed: boolean }> {
  const { booking, reason } = await assertBookingCancel(actor, ticketId, body);
  const { cancelTicket } = await import("./events.js");
  const done = await cancelTicket(actor, ticketId, { reason: reason ?? undefined });
  if (!done.ok) throw new ServiceError(done.reason === "already" ? "invalid" : "not_found", done.reason === "already" ? "This booking is already cancelled." : "No such booking.");
  const [ev] = await db.select({ title: events.title }).from(events).where(eq(events.id, booking.eventId)).limit(1);
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.booking_cancelled", subjectId: booking.memberId, subjectLabel: ev?.title ?? null, detail: { eventId: booking.eventId, ticketId, refunded: done.refunded, refundFailed: done.refundFailed, ...(done.refundUnconfirmed ? { refundUnconfirmed: true } : {}), emailed: done.notified } });
  return { id: ticketId, event_id: booking.eventId, emailed: done.notified, refunded: done.refunded, refund_failed: done.refundFailed, refund_unconfirmed: done.refundUnconfirmed };
}

// ── Emailing the people on an event ──────────────────────────────────────────

export const NOTE_AUDIENCES = ["attendees", "speakers"] as const;
export type NoteAudience = (typeof NOTE_AUDIENCES)[number];
const isAudience = (v: unknown): v is NoteAudience => typeof v === "string" && (NOTE_AUDIENCES as readonly string[]).includes(v);
/** The most of a note's words a hold shows, as a campaign's. */
export const NOTE_SHOWN = 4_000;

type NotePlan = { audience: NoteAudience; subject: string; text: string };

const noteWords = (body: Record<string, unknown>) => ({ subject: typeof body.subject === "string" ? body.subject.trim() : "", text: typeof body.body === "string" ? body.body.trim() : "" });

/** Who a note reaches now: everyone at the event (booked, speakers, hosts), or everyone
 *  on the programme with an address, as the send reckons them. */
async function noteRecipients(eventId: string, audience: NoteAudience): Promise<{ count: number; named: { name: string; email: string }[]; missing: string[] }> {
  const ev = await db.select({ id: events.id, startsAt: events.startsAt, endsAt: events.endsAt }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev[0]) return { count: 0, named: [], missing: [] };
  if (audience === "attendees") {
    const { eventEveryone } = await import("./event-messages.js");
    return { count: (await eventEveryone(ev[0])).length, named: [], missing: [] };
  }
  const { eventProgramme } = await import("./event-messages.js");
  const { recipients, missingEmail } = await eventProgramme(ev[0]);
  const named = recipients.flatMap((r) => (r.email ? [{ name: r.name, email: r.email }] : []));
  return { count: named.length, named, missing: missingEmail };
}

/**
 * May `actor` email this event's people, as asked? Events at Edit on it, as
 * the event's Email those booked and Email the speakers. Then a subject and a
 * message the owner can read whole: nothing hidden, no word mixing alphabets,
 * no link in the subject, and somebody to send it to.
 */
export async function assertAttendeeMessage(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<NotePlan> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", NO_EVENT);
  await assertEventAccess(actor, eventId, "write");
  const row = await liveRow(eventId);
  if (!row) throw new ServiceError("not_found", NO_EVENT);
  const audience = body.to;
  if (!isAudience(audience)) throw new ServiceError("invalid", 'Say who it goes to: "attendees" (everyone at the event: those booked, the speakers and the hosts) or "speakers" (the speakers and hosts).');
  const { subject, text } = noteWords(body);
  if (!subject || !text) throw new ServiceError("invalid", "A subject and a message are both required.");
  const where = `send it from the event's page in Harbour: ${eventInHarbour(eventId)}`;
  assertPlain("subject", "", subject, where, { phones: true });
  assertPlain("message", "", text, where, { links: true, phones: true });
  if (text.length > NOTE_SHOWN) throw new ServiceError("invalid", `The message is too long to show its owner in full (${NOTE_SHOWN} characters at most): ${where}.`);
  const reach = await noteRecipients(eventId, audience);
  if (audience === "speakers" && reach.missing.length > 0) throw new ServiceError("invalid", keyHides(actor, "basic") ? SPEAKER_EMAIL_MISSING_UNNAMED : `${speakerEmailMissing(reach.missing[0]!)} Add it on the event's page in Harbour: ${eventInHarbour(eventId)}`);
  if (reach.count === 0) throw new ServiceError("invalid", audience === "attendees" ? "Nobody at this event has an email address in Harbour yet." : "Nobody on the programme has an email address.");
  return { audience, subject, text };
}

/** Send it, as the owner allowed: the event's own Email those booked or Email
 *  the speakers, logged on its Emails tab, filed "Emailed the people on an
 *  event" via the key. */
export async function messageAttendeesForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ id: string; event_id: string; to: NoteAudience; sent: number; addressed: number }> {
  const plan = await assertAttendeeMessage(actor, eventId, body);
  const { sendEventMessage, sendSpeakerNote } = await import("./event-messages.js");
  const done = plan.audience === "attendees" ? await sendEventMessage(actor, eventId, plan.subject, plan.text) : await sendSpeakerNote(actor, eventId, plan.subject, plan.text);
  const [ev] = await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1);
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "event.note_sent", subjectLabel: ev?.title ?? null, detail: { eventId, messageId: done.id, to: plan.audience, sent: done.sent, addressed: done.addressed } });
  return { id: done.id, event_id: eventId, to: plan.audience, sent: done.sent, addressed: done.addressed };
}

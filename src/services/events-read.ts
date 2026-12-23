import { and, asc, count, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { eventSaleOver } from "../lib/event-attendance.js";
import { liveUntil } from "./event-attendance-sql.js";
import { baseUrl } from "../lib/env.js";
import { descriptionToText } from "../lib/event-description.js";
import { asRefundPolicy, type RefundPolicy } from "../lib/event-refund.js";
import { buildIcs, type IcalEvent } from "../lib/ical.js";
import { UUID_RE } from "../lib/ids.js";
import { isEventLive, liveAttendanceLabel } from "../lib/event-live.js";
import { eventTickets, events, venues, type EventAttachment, type EventLink, type EventSpeaker } from "../db/schema/index.js";
import { listImageRefs, type ImageRef } from "./site-media.js";
import { eventOrganiserRecipients } from "./event-organisers.js";
import { eventGuests, eventPeopleFor, eventPeopleForMany, type EventPersonView } from "./event-people.js";
import { type Actor } from "./authz.js";
import { assertEventsReach } from "./event-access.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { conferencesOnly } from "../lib/capabilities.js";
import { eventAsksDietary } from "../lib/dietary.js";
import { wpPlacesByEvent } from "./wp-event-places.js";
import { eventDays, priceLine } from "../lib/format.js";
import { type TicketTier, bookedByTypeForMany, bookedCountsForMany, ticketTiersFor, ticketTiersForMany } from "./events-tiers.js";
import { bookedByTypeFor, ticketCountFor } from "./events-booking.js";
import { ORG_DOMAIN, ORG_NAME, ORG_SHORT_NAME } from "../lib/org.js";

// Reading events: the public listings, cards, feed and detail pages, and the
// admin list. Re-exported by `services/events.ts`.

const FORMAT_LABEL: Record<string, string> = { in_person: "In person", online: "Online", hybrid: "In person & online" };
export const formatLabel = (f: string) => FORMAT_LABEL[f] ?? f;

// Public events service — published events only, split into upcoming and past
// relative to "now". No authz (public listings). The SSR pages call this
// in-process (no HTTP self-call), per the layered convention.

export type EventSummary = {
  id: string;
  slug: string;
  title: string;
  category: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string;
  /** The headline PAIR — cheapest unrestricted public rate, cheapest members'
   *  rate. What the event costs, for a report, an admin list or an email. NOT
   *  what a given reader pays: a concession is deliberately excluded from the
   *  public half, so quote `tiers` through lib/event-price.ts for that. */
  memberPricePennies: number | null;
  publicPricePennies: number | null;
  capacity: number | null;
  /** Places already taken — LIVE tickets, cancellations excluded. Carried on the
   *  summary because `capacity` alone cannot answer the only question a listing
   *  asks about the room: is there space. Read it through
   *  `isFull`/`placesLeft` in lib/event-capacity.ts, never by subtracting here. */
  booked: number;
  bookingOpen: boolean;
  /** Every rate this event sells, in the organiser's order. Carried on the
   *  summary so a card can quote the cheapest rate ITS reader can book. */
  tiers: TicketTier[];
  /** Live places taken per ticket type, keyed by the type's id, for a type's
   *  "At most N places" (lib/event-capacity.ts `typeBooked`). The same count
   *  `bookEvent` refuses on. On the summary too, so a listing can tell a room
   *  whose every type is at its limit from one with places (`noPlaceFor`). */
  bookedByType: Record<string, number>;
  /** Called off. A listing says so on the row, as the search does. */
  cancelled: boolean;
};

export type EventDetail = EventSummary & {
  /** Maps link for the venue (in-person events) — shown next to the address. */
  venueMapsUrl: string | null;
  description: string;
  memberOnly: boolean;
  bookingOpen: boolean;
  format: string;
  recordingAvailable: boolean;
  /** Whether the page DRAWS "Contact the organiser": switched on AND somebody
   *  to reach (`enquiryFormShown`). The organisers stay private. */
  contactFormEnabled: boolean;
  /** How many organisers an enquiry reaches — the words only, "organiser" or
   *  "organisers". Never who they are. */
  organiserCount: number;
  /** Invite an optional donation. Per event; on by default for new events. */
  donationsEnabled: boolean;
  /** What a booker gets back if they cancel their own place. */
  refundPolicy: RefundPolicy;
  /** Booking asks for dietary notes: catered AND asking (lib/dietary.ts). */
  asksDietary: boolean;
  /** Called off. The page still renders (people booked) but says so and stops
   *  offering booking. */
  cancelled: boolean;
  cancellationReason: string | null;
  links: EventLink[];
  attachments: EventAttachment[];
  /** The promotional picture, resolved to something an <img> can use. Null when
   *  the event has none, and also when the picture it named has since gone. */
  image: ImageRef | null;
  /** Speakers with their headshots resolved. See `resolvePictures`. */
  speakers: SpeakerView[];
  /** Members linked to this event, with a profile link where they have a public
   *  one. The free-text `speakers` above are everybody else. */
  people: EventPersonView[];
};

/** A speaker as the public page renders one: the words, and the picture already
 *  looked up. The page decides layout and nothing else. */
export type SpeakerView = { name: string; bio: string; image: ImageRef | null };

/**
 * Resolve an event's pictures — the promotional one and every headshot — in ONE
 * query rather than one per picture. A conference with eight speakers is nine
 * pictures on a page that is already doing a tier read and a ticket count.
 *
 * A picture that has gone from the library comes back as null rather than as a
 * broken <img>: the delete path refuses while an event still refers to one, so
 * this is the belt to that braces, not the everyday case.
 */
async function resolvePictures(row: { imageId: string | null; speakers: EventSpeaker[] | null }): Promise<{ image: ImageRef | null; speakers: SpeakerView[] }> {
  const speakers = row.speakers ?? [];
  const refs = await listImageRefs([row.imageId, ...speakers.map((s) => s.imageId)].filter((id): id is string => !!id));
  return {
    image: row.imageId ? (refs.get(row.imageId) ?? null) : null,
    speakers: speakers.map((s) => ({ name: s.name, bio: s.bio, image: s.imageId ? (refs.get(s.imageId) ?? null) : null })),
  };
}

const summary = {
  id: events.id,
  slug: events.slug,
  title: events.title,
  category: events.category,
  startsAt: events.startsAt,
  endsAt: events.endsAt,
  location: events.location,
  memberPricePennies: events.memberPricePennies,
  publicPricePennies: events.publicPricePennies,
  capacity: events.capacity,
  bookingOpen: events.bookingOpen,
  cancelledAt: events.cancelledAt,
};

const toSummary = (r: typeof events.$inferSelect | Record<string, unknown>, tiers: TicketTier[] = [], booked = 0, bookedByType: Record<string, number> = {}): EventSummary => ({
  id: r.id as string,
  slug: r.slug as string,
  title: r.title as string,
  category: (r.category as string | null) ?? "",
  startsAt: r.startsAt as Date,
  endsAt: (r.endsAt as Date | null) ?? null,
  location: (r.location as string | null) ?? "",
  memberPricePennies: (r.memberPricePennies as number | null) ?? null,
  publicPricePennies: (r.publicPricePennies as number | null) ?? null,
  capacity: (r.capacity as number | null) ?? null,
  booked,
  bookingOpen: (r.bookingOpen as boolean | undefined) ?? true,
  cancelled: ((r.cancelledAt as Date | null | undefined) ?? null) != null,
  tiers,
  bookedByType,
});

/** Summaries for a set of rows — each with its own tiers and its own places
 *  taken, in and by type, in three extra queries for the whole listing rather
 *  than three per card. */
async function toSummaries(rows: Record<string, unknown>[]): Promise<EventSummary[]> {
  const ids = rows.map((r) => r.id as string);
  const [byEvent, bookedBy, byType] = await Promise.all([ticketTiersForMany(ids), bookedCountsForMany(ids), bookedByTypeForMany(ids)]);
  return rows.map((r) => toSummary(r, byEvent.get(r.id as string) ?? [], bookedBy.get(r.id as string) ?? 0, byType.get(r.id as string) ?? {}));
}

/** Upcoming (soonest first) and past (most recent first) published events. */
export async function listEvents(now: Date = new Date()): Promise<{
  upcoming: EventSummary[];
  past: EventSummary[];
}> {
  // "Upcoming" means not-yet-ended, so an event happening RIGHT NOW stays in
  // upcoming (at the top) with its Live-now tag, rather than dropping to Past
  // the moment it starts. A missing end time assumes a 2h window (== isEventLive).
  const notEnded = sql`coalesce(${events.endsAt}, ${events.startsAt} + interval '2 hours') >= ${now.toISOString()}::timestamptz`;
  const [up, pa] = await Promise.all([
    db
      .select(summary)
      .from(events)
      .where(and(eq(events.published, true), notEnded))
      .orderBy(asc(events.startsAt)),
    db
      .select(summary)
      .from(events)
      .where(and(eq(events.published, true), sql`not (${notEnded})`))
      .orderBy(desc(events.startsAt)),
  ]);
  // One tiers query for both halves, not one each: the split is a display
  // decision, and the database has no idea the same page asked twice.
  const withTiers = await toSummaries([...up, ...pa]);
  return { upcoming: withTiers.slice(0, up.length), past: withTiers.slice(up.length) };
}

/** The iCalendar PRODID: this installation, then the product. */
export const ICS_PROD_ID = `-//${ORG_NAME}//Harbour//EN`;
/** One event's UID, the same in the feed and in its own .ics, so a client
 *  holding both dedupes them into one entry. */
export const eventUid = (id: string): string => `${id}@${ORG_DOMAIN}`;

/** Public iCalendar feed of all published events — subscribe once from Google /
 *  Apple / Outlook and Society events appear in your own calendar. Vendor-neutral;
 *  no auth (published events are already public). */
export async function eventsIcsFeed(now: Date = new Date()): Promise<string> {
  const rows = await db
    .select({ id: events.id, slug: events.slug, title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, location: events.location, description: events.description })
    .from(events)
    .where(eq(events.published, true))
    .orderBy(asc(events.startsAt));
  const base = baseUrl();
  const items: IcalEvent[] = rows.map((r) => ({
    uid: eventUid(r.id),
    start: r.startsAt,
    end: r.endsAt,
    title: r.title,
    location: r.location || null,
    url: `${base}/events/${r.slug}`,
    // 🛑 PLAIN TEXT. iCalendar DESCRIPTION is a text property, so `<p>` reaches
    // Google Calendar as the characters `<p>`. The rich version renders on the
    // page the URL above points at.
    description: descriptionToText(r.description) || null,
  }));
  return buildIcs(items, { prodId: ICS_PROD_ID, calName: `${ORG_SHORT_NAME} events`, now });
}

/** The soonest upcoming event, plus the next few after it — for the homepage. */
export async function nextEvents(now: Date = new Date(), after = 2): Promise<{
  next: EventSummary | null;
  then: EventSummary[];
}> {
  const rows = await db
    .select(summary)
    .from(events)
    .where(and(eq(events.published, true), liveUntil(">=", now)))
    .orderBy(asc(events.startsAt))
    .limit(1 + after);
  const all = await toSummaries(rows);
  return { next: all[0] ?? null, then: all.slice(1) };
}

/** One event as a card: what a picture, a title and a date need, and no more. */
export type EventCard = {
  slug: string;
  title: string;
  category: string;
  startsAt: Date;
  endsAt: Date | null;
  image: ImageRef | null;
  /** Members linked to this event, for the line of names under the title.
   *  Carries `href` like everywhere else, though the card cannot use it — the
   *  whole card is already a link (see EventCards.astro). */
  people: EventPersonView[];
};

/**
 * The next few events, WITH their promotional pictures — for the page editor's
 * cards block.
 *
 * Separate from `nextEvents` rather than an option on it, because the picture
 * is a second query: the homepage's one-line "next event" would pay for a join
 * it never renders. `EventSummary` deliberately has no image for the same
 * reason, so this returns its own narrow shape.
 *
 * 🛑 `limit` IS CLAMPED BY THE CALLER, not here — `teaserCount` in
 * lib/page-body.ts is what a page body's `data-count` passes through, and it is
 * in `lib/` so the editor and the renderer share one range. This still floors
 * at 1 so a bad call cannot ask Postgres for `limit -3`.
 */
export async function upcomingEventCards(limit: number, now: Date = new Date()): Promise<EventCard[]> {
  const rows = await db
    .select({ ...summary, imageId: events.imageId })
    .from(events)
    .where(and(eq(events.published, true), liveUntil(">=", now)))
    .orderBy(asc(events.startsAt))
    .limit(Math.max(1, Math.trunc(limit)));
  // One lookup for every picture, and one for every linked person — not one
  // per card of either.
  const refs = await listImageRefs(rows.map((r) => r.imageId).filter((id): id is string => !!id));
  const people = await eventPeopleForMany(rows.map((r) => r.id));
  return rows.map((r) => ({
    slug: r.slug,
    title: r.title,
    category: r.category ?? "",
    startsAt: r.startsAt,
    endsAt: r.endsAt ?? null,
    image: r.imageId ? (refs.get(r.imageId) ?? null) : null,
    people: people.get(r.id) ?? [],
  }));
}

export type HappeningNow = { slug: string; title: string; attendanceLabel: string | null };

/**
 * The online event running RIGHT NOW, for the homepage's "happening now" state.
 *
 * Online-only by design: a live attendee count is meaningless for an in-person
 * event, and we have no way to know it anyway. The count itself is only shown once
 * it passes the threshold and while it's fresh (see liveAttendanceLabel) — so a
 * dropped webhook degrades to "Happening now" rather than a stale number, and the
 * homepage returns to normal as soon as the meeting ends.
 */
export async function happeningNow(now: Date = new Date()): Promise<HappeningNow | null> {
  const rows = await db
    .select({
      slug: events.slug,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      format: events.format,
      live: events.zoomLiveParticipants,
      liveAt: events.zoomLiveUpdatedAt,
    })
    .from(events)
    .where(and(eq(events.published, true), lte(events.startsAt, now), inArray(events.format, ["online", "hybrid"])))
    .orderBy(desc(events.startsAt))
    .limit(5);
  const ev = rows.find((r) => isEventLive(r.startsAt, r.endsAt, now));
  if (!ev) return null;
  return { slug: ev.slug, title: ev.title, attendanceLabel: liveAttendanceLabel(ev.live, ev.liveAt, now) };
}

// ── Admin ────────────────────────────────────────────────────────────────

export type AdminEvent = {
  id: string;
  slug: string;
  title: string;
  category: string;
  date: string;
  /** ISO start — the admin list sorts by date off this, not the display string. */
  ts: string;
  /** ISO end (null if none) — drives the "Live now" tag. */
  endsAt: string | null;
  location: string;
  description: string;
  price: string;
  capacity: number | null;
  /** Live seats, with the places WordPress sold (services/wp-event-places.ts). */
  booked: number;
  /** Of `booked`, the places WordPress sold. */
  wpPlaces: number;
  published: boolean;
  status: "Upcoming" | "Past";
};

/** All events (incl. drafts) for the staff app, newest first. Anyone who reaches Events; a Conference organiser gets the conferences. */
export async function listEventsForAdmin(actor: Actor, now: Date = new Date()): Promise<AdminEvent[]> {
  assertEventsReach(actor);
  // A Conference organiser's list is the conferences, and so is everything
  // built on this one.
  const rows = await db
    .select()
    .from(events)
    .where(conferencesOnly(actor) ? eq(events.category, CONFERENCE_CATEGORY) : undefined)
    .orderBy(desc(events.startsAt));

  // Booked counts for EVERY event in one grouped query, not one per row: the
  // list is the only place an organiser sees whether an event is filling up,
  // and N+1 on a page that already loads every event would make it the slowest
  // screen in Harbour. Cancelled tickets don't hold a seat, same rule as
  // ticketCountFor.
  const counts = await db
    .select({ eventId: eventTickets.eventId, n: count(eventTickets.id) })
    .from(eventTickets)
    .where(isNull(eventTickets.cancelledAt))
    .groupBy(eventTickets.eventId);
  const bookedFor = new Map(counts.map((c) => [c.eventId, Number(c.n)]));
  // And the places WordPress sold for the events held before Harbour
  // (services/wp-event-places.ts), so the list shows their headcount too.
  const wpPlaces = await wpPlacesByEvent(rows.map((r) => r.id));

  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    category: r.category ?? "",
    date: eventDays(r.startsAt, r.endsAt),
    ts: r.startsAt.toISOString(),
    endsAt: r.endsAt ? r.endsAt.toISOString() : null,
    location: r.location ?? "",
    description: r.description ?? "",
    price: priceLine(r.memberPricePennies, r.publicPricePennies),
    capacity: r.capacity,
    booked: (bookedFor.get(r.id) ?? 0) + (wpPlaces.get(r.id) ?? 0),
    wpPlaces: wpPlaces.get(r.id) ?? 0,
    published: r.published,
    status: eventSaleOver(r, now) ? "Past" : "Upcoming",
  }));
}

/** A published event by id (the .ics endpoint and other id-keyed public reads). */
export async function getEventById(id: string): Promise<EventDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, id), eq(events.published, true)))
    .limit(1);
  if (!row) return null;
  const organiserCount = (await eventOrganiserRecipients(row.id)).length;
  return {
    ...toSummary(row),
    description: row.description ?? "",
    memberOnly: row.memberOnly,
    bookingOpen: row.bookingOpen,
    format: row.format,
    recordingAvailable: row.recordingAvailable,
    contactFormEnabled: enquiryFormShown(row.contactFormEnabled, organiserCount),
    organiserCount,
    donationsEnabled: row.donationsEnabled,
    refundPolicy: asRefundPolicy(row.refundPolicy),
    asksDietary: eventAsksDietary(row),
    cancelled: row.cancelledAt != null,
    cancellationReason: row.cancellationReason,
    venueMapsUrl: row.venueId
      ? ((await db.select({ mapsUrl: venues.mapsUrl }).from(venues).where(eq(venues.id, row.venueId)).limit(1))[0]?.mapsUrl ?? null)
      : null,
    tiers: await ticketTiersFor(row.id),
    // One event, so the single-row count rather than the grouped one — and the
    // SAME count the booking check runs, so the page and the server cannot
    // disagree about whether there is a seat.
    booked: await ticketCountFor(row.id),
    bookedByType: await bookedByTypeFor(row.id),
    links: row.links ?? [],
    attachments: row.attachments ?? [],
    people: await eventPeopleFor(row.id),
    ...(await resolvePictures({ imageId: row.imageId, speakers: await eventGuests(row.id, row.speakers) })),
  };
}

/** Whom an enquiry from a published event's contact form reaches: EVERY
 *  organiser, in order. Empty when the form is off or there is nobody to
 *  reach. Never exposed to the page — the enquiry endpoint uses it
 *  server-side. */
export async function getEventOrganisers(eventId: string): Promise<{ email: string; firstName: string }[]> {
  if (!UUID_RE.test(eventId)) return [];
  const [row] = await db
    .select({ enabled: events.contactFormEnabled })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.published, true)))
    .limit(1);
  if (!row?.enabled) return [];
  return (await eventOrganiserRecipients(eventId)).map((o) => ({ email: o.email, firstName: o.firstName }));
}

/**
 * Whether the public event page draws "Got a question? Contact the organiser".
 *
 * 🛑 NO ORGANISER, NO FORM. Switched on with nobody to reach, the form would
 * fail every enquiry with "Sorry, we couldn't send that just now". The switch
 * keeps its value, so adding an organiser later brings the form back without
 * anybody ticking it again. Counted from the LIST, not the mirror column:
 * erasing the first of two organisers empties the column and leaves the
 * second, who still takes enquiries.
 */
function enquiryFormShown(contactFormEnabled: boolean, organiserCount: number): boolean {
  return contactFormEnabled && organiserCount > 0;
}

/** Whether the slug has a public event page, without loading its details. */
export async function publishedEventExists(slug: string): Promise<boolean> {
  const [row] = await db.select({ id: events.id }).from(events).where(and(eq(events.slug, slug), eq(events.published, true))).limit(1);
  return row !== undefined;
}

export async function getEventBySlug(slug: string): Promise<EventDetail | null> {
  const [row] = await db
    .select()
    .from(events)
    .where(and(eq(events.slug, slug), eq(events.published, true)))
    .limit(1);
  if (!row) return null;
  const venueMapsUrl = row.venueId
    ? ((await db.select({ mapsUrl: venues.mapsUrl }).from(venues).where(eq(venues.id, row.venueId)).limit(1))[0]?.mapsUrl ?? null)
    : null;
  const organiserCount = (await eventOrganiserRecipients(row.id)).length;
  return {
    ...toSummary(row),
    description: row.description ?? "",
    memberOnly: row.memberOnly,
    bookingOpen: row.bookingOpen,
    format: row.format,
    recordingAvailable: row.recordingAvailable,
    contactFormEnabled: enquiryFormShown(row.contactFormEnabled, organiserCount),
    organiserCount,
    donationsEnabled: row.donationsEnabled,
    refundPolicy: asRefundPolicy(row.refundPolicy),
    asksDietary: eventAsksDietary(row),
    cancelled: row.cancelledAt != null,
    cancellationReason: row.cancellationReason,
    venueMapsUrl,
    tiers: await ticketTiersFor(row.id),
    // The event page reads this off the record rather than asking for the same
    // count itself: two sources for "how full is it" on one page let the card and
    // the panel disagree.
    booked: await ticketCountFor(row.id),
    bookedByType: await bookedByTypeFor(row.id),
    links: row.links ?? [],
    attachments: row.attachments ?? [],
    people: await eventPeopleFor(row.id),
    ...(await resolvePictures({ imageId: row.imageId, speakers: await eventGuests(row.id, row.speakers) })),
  };
}

import { and, asc, count, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { descriptionToHtml, isRichDescription } from "../lib/event-description.js";
import { sanitizeRichTextHtml } from "../lib/html-sanitize.js";
import { UUID_RE } from "../lib/ids.js";
import { SPEAKER_EMAIL_MISSING_UNNAMED, speakerEmailErrors } from "../lib/event-speakers.js";
import { eventHasPassed, eventSaleOver } from "../lib/event-attendance.js";
import { isEventFormat, isOnlinePlatform } from "../lib/event-platforms.js";
import { asRefundPolicy, isRefundPolicy, type RefundPolicy } from "../lib/event-refund.js";
import { slugify } from "../lib/slug.js";
import { eventProposals, eventTicketTypes, eventTickets, events, venues, type EventAttachment, type EventLink, type EventSpeaker } from "../db/schema/index.js";
import { listImageRefs } from "./site-media.js";
import { recordAudit } from "./audit.js";
import { recordingBuyerCount } from "./event-recording-sales.js";
import { cleanEventOrganisers, eventOrganisersForEditor, setEventOrganisers } from "./event-organisers.js";
import { type PersonHit } from "./people-lookup.js";
import { cleanEventPeople, cleanPersonCards, eventGuests, eventPeopleForEditor, eventPersonCardsForEditor, setEventPersonCards, type EventPersonCard, MAX_EVENT_PEOPLE, setEventGuests, programmeMark, setEventPeople, TOO_MANY_EVENT_PEOPLE, type EventPersonLink } from "./event-people.js";
import { ServiceError, type Actor } from "./authz.js";
import { forKey, keyHides } from "../lib/api-key-grants.js";
import { assertEventAccess, assertEventsChange, assertEventsReach } from "./event-access.js";
import { withUniqueRetry } from "./db-retry.js";
import { hasSaleEnd, keptTypeIds, normaliseMaxPlaces, normaliseSaleEnd, weeksBeforeEvent } from "../lib/event-tiers.js";
import { limitAboveTotal } from "../lib/event-capacity.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { can, roleCan } from "../lib/capabilities.js";
import { zoomLive } from "./event-zoom.js";
import { eventAsksDietary } from "../lib/dietary.js";
import { deleteObject } from "./storage.js";
import { isEventCategory, londonLocalToUtc, pounds, venueLabel } from "../lib/format.js";
import { type TicketTier, deriveFromTiers, ticketTiersFor } from "./events-tiers.js";
import { cleanAttachments, cleanLinks, cleanSpeakers, eventAttachmentMime } from "./events-fields.js";
import { saveGuestSpeakers } from "./events-booking.js";

// What moved out of this file lives beside it; every name it exported before
// is re-exported here, so callers import from `services/events.ts` as ever.
export { deriveFromTiers } from "./events-tiers.js";
export type { TicketTier } from "./events-tiers.js";
export { MAX_EVENT_ATTACHMENT_BYTES, EVENT_ATTACHMENT_TYPES, eventAttachmentMime, cleanLinks, cleanAttachments, cleanSpeakers, uploadEventAttachment, getEventAttachment } from "./events-fields.js";
export type { AttachmentUploadResult } from "./events-fields.js";
export { ownTicketsFor, holdsMemberRate, publishedEventSlug, bookedByTypeFor, ticketCountFor, findOrCreatePerson, saveGuestSpeakers, bookEvent, releaseUnpaidBooking } from "./events-booking.js";
export type { BookResult } from "./events-booking.js";
export { formatLabel, listEvents, eventsIcsFeed, nextEvents, upcomingEventCards, happeningNow, listEventsForAdmin, getEventById, getEventOrganisers, getEventBySlug } from "./events-read.js";
export type { EventSummary, EventDetail, SpeakerView, EventCard, HappeningNow, AdminEvent } from "./events-read.js";
export { cancelTicket, cancelOwnTicket, deleteEvent, cancelEvent, refundLine } from "./events-cancel.js";
export type { CancelResult } from "./events-cancel.js";

export type { EventAttachment, EventLink, EventSpeaker } from "../db/schema/index.js";

/** Which of these ids are pictures the file library actually holds. The same
 *  read the public page does — `listImageRefs` already drops anything that is
 *  not a picture, so asking it is asking exactly the right question. */
const knownPictureIds = async (ids: (string | null | undefined)[]): Promise<Set<string>> =>
  new Set((await listImageRefs(ids.filter((id): id is string => !!id))).keys());

/**
 * One ticket price, for an audit entry.
 *
 * 🛑 Null and zero are DIFFERENT and the trail must not blur them: null is a
 * price nobody has set, zero is a ticket that is deliberately free. Rendering
 * both as "£0" would turn "we forgot to price it" and "we chose not to charge"
 * into the same line, which is the question somebody reads this entry to settle.
 */
const auditPrice = (p: number | null): string => (p == null ? "not set" : p === 0 ? "free" : pounds(p));

export type AdminEventFull = {
  id: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  startsAtLocal: string; // yyyy-MM-ddTHH:mm for a datetime-local input
  endsAtLocal: string;
  format: string;
  location: string;
  recordingAvailable: boolean;
  memberOnly: boolean;
  bookingOpen: boolean;
  capacity: number | null;
  publicPricePennies: number | null;
  memberPricePennies: number | null;
  venueId: string | null;
  joinUrl: string | null;
  contactFormEnabled: boolean;
  /** Invite an optional donation. Per event; on by default for new events. */
  donationsEnabled: boolean;
  /** The Society supplies the food, and whether booking asks for dietary
   *  requirements (lib/dietary.ts). */
  catered: boolean;
  asksDietary: boolean;
  /** Whether Zoom is CONFIGURED for this installation, and whether this event has
   *  a meeting yet. Both are needed by the editor, because the "Online meeting
   *  link" field means different things in the two worlds: with Zoom live Harbour
   *  creates the meeting and each attendee gets their OWN registration link, and
   *  the field is for a meeting hosted elsewhere; without it, the field is the one
   *  link everybody gets. */
  zoomLive: boolean;
  zoomMeetingId: string | null;
  /** Live places holding their own Zoom link, while a change of platform would
   *  still delete the meeting (before the start, event-zoom.ts
   *  `syncEventMeeting`); 0 otherwise. The editor warns with it. */
  zoomLinkHolders: number;
  /** Who has bought its recording (`recordingBuyerCount`): Unpublish says so. */
  recordingBuyers: number;
  /** 'zoom' | 'teams' | 'meet' | 'other'; null for in-person. */
  onlinePlatform: string | null;
  /** What a booker gets back if they cancel their own place (lib/event-refund.ts). */
  refundPolicy: RefundPolicy;
  /** Everyone who organises it, in order — the picker's value: name, email and
   *  member or not, carried with the event so the record can state them without
   *  the People list, which a Conference organiser does not reach. An erased
   *  person is simply not there. */
  organisers: PersonHit[];
  /** Each linked speaker and host as this event bills them (event-people.ts). */
  personCards: EventPersonCard[];
  cpdHours: number | null;
  cpdActivityType: number | null;
  published: boolean;
  /** Called off (distinct from unpublished — the attendees were told). */
  cancelled: boolean;
  cancellationReason: string | null;
  status: "Upcoming" | "Past";
  tiers: TicketTier[];
  links: EventLink[];
  attachments: EventAttachment[];
  /** The promotional picture's id, RAW — the editor loads the picture library
   *  for its picker anyway, so resolving it here would be the same lookup
   *  twice. The public shape (EventDetail) resolves; this one does not. */
  imageId: string | null;
  speakers: EventSpeaker[];
  /** Members linked to this event, in order — the picker's value. Names come
   *  with them so the pills can be drawn before the member list arrives. */
  people: EventPersonLink[];
  /** The call for proposals' form, or null (docs/conference-proposals.md). */
  proposalsFormId: string | null;
  /** The call's last day ("2027-03-01"), or null: no day, not open. Not copied
   *  by `duplicateEvent` — next year's call closes on next year's day. */
  proposalsCloseOn: string | null;
};

// London wall-clock string for a <input type="datetime-local"> (yyyy-MM-ddTHH:mm).
const toLocalInput = (d: Date | null): string => {
  if (!d) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${p("year")}-${p("month")}-${p("day")}T${p("hour")}:${p("minute")}`;
};

// Ensure a slug is unique by appending -2, -3… as needed (journal pattern).
async function uniqueEventSlug(base: string): Promise<string> {
  let slug = base;
  for (let n = 2; (await db.select({ id: events.id }).from(events).where(eq(events.slug, slug)).limit(1)).length > 0; n++) {
    slug = `${base}-${n}`;
  }
  return slug;
}
const slugifyTitle = (s: string) => slugify(s, "event");

/** What "Add an event" sends: the whole page, in one request. `published` is
 *  deliberately absent — see below. */
export type EventCreate = { title?: string } & Omit<EventUpdate, "published">;

/**
 * The one installation fact the Details form STATES that no event owns: whether
 * Harbour makes Zoom meetings itself. The create page has no event to read it
 * off, and a guessed value makes the form lie in the one direction that costs
 * something: told that Harbour will make the meeting when it will not, the
 * office never pastes the link, and the event goes out with no way in.
 * `getEventForAdmin` reads it the same way, for the same field.
 */
export async function eventFormDefaults(actor: Actor): Promise<{ zoomLive: boolean }> {
  assertEventsReach(actor);
  return { zoomLive: await zoomLive() };
}

/** The start as a real Date, or null for anything this cannot make one from.
 *  `starts_at` is NOT NULL with no default, so a bad string here is an insert
 *  that fails with a constraint error instead of a sentence about the date. */
function startOf(local: unknown): Date | null {
  if (typeof local !== "string" || local.trim() === "") return null;
  const d = londonLocalToUtc(local);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Create a draft event from everything the create page collected, in ONE call.
 *
 * 🛑 IT TAKES THE WHOLE EVENT, NOT A TITLE, AND THAT IS THE POINT. "Add an
 * event" is one vertical page with one Create at the foot, and one button that
 * commits has to be one request that commits — no region may save before the
 * row exists, or a half-made event survives a browser being closed mid-form.
 * Backing out of creation leaves NOTHING, so the events list does not fill
 * with empty drafts nobody can tell apart.
 *
 * 🛑 IT IS BORN A DRAFT AND THERE IS NO WAY TO ASK OTHERWISE. `published` is
 * typed out of the input rather than merely ignored: publishing is the record's
 * Status… act, where the dialog states what going on the site means, and a
 * creation form that could quietly publish would be a second route past it.
 *
 * Everything except the title and the start goes through `updateEvent`, so the
 * create page gets the record's validation exactly — the category check, the
 * rich-text sanitiser, the picture-id check, the tier replace, the derived
 * headline prices — rather than a second, thinner copy of it here.
 */
export async function createEvent(actor: Actor, input: EventCreate): Promise<{ id: string }> {
  // 🛑 MAKING AN EVENT IS CHANGING EVENTS, asked before the insert: Events at
  // Edit, or the Conference organiser's own scope. Reaching the section (a
  // key's Events at View) lists events; it never makes one.
  assertEventsChange(actor);
  // 🛑 A CONFERENCE ORGANISER'S EVENT IS BORN A CONFERENCE, in the insert
  // itself: `updateEvent` below asks the gate about the row, so a row born
  // uncategorised would refuse the rest of their own form. A category of any
  // other kind in the input is refused there too, and the insert undone.
  const bornConference = !roleCan(actor, "events", "write");
  const clean = (typeof input.title === "string" ? input.title : "").trim() || "New event";
  // The real start when the page supplied one, so the reminders below are seeded
  // against the actual date rather than a placeholder a week out. Next week is
  // the fallback for an API consumer that sends only a title.
  const startsAt = startOf(input.startsAtLocal) ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  // No category in the insert: it arrives (or doesn't) through updateEvent's
  // check below rather than being trusted here.
  // Re-mint the slug if a concurrent create takes it (events_slug_unique → 23505).
  const row = await withUniqueRetry(async () => {
    const slug = await uniqueEventSlug(slugifyTitle(clean));
    const [r] = await db
      .insert(events)
      .values({ title: clean, slug, startsAt, published: false, ...(bornConference ? { category: CONFERENCE_CATEGORY } : {}) })
      .returning({ id: events.id });
    return r;
  });
  // Seed the default reminder schedule: the attend reminder, and the reminders
  // to book (Active members, 3 weeks + 3 days before) for a creator who could
  // add those by hand, which takes the Emails section
  // (services/event-reminders.ts). Recomputed whenever the date moves, and
  // removable.
  const { createDefaultReminders } = await import("./event-reminders.js");
  await createDefaultReminders(row!.id, startsAt, { book: can(actor, "emails", "edit") });

  // `title` and `startsAtLocal` are already in the row; sending them again would
  // only make updateEvent reschedule the reminders that were just seeded.
  // `published` is destructured off at RUN time as well as typed off: the type
  // stops our own callers, and this stops a hand-written POST from publishing an
  // event without ever passing the record's Publish dialog.
  const { title: _title, startsAtLocal: _startsAtLocal, published: _published, ...rest } = input as EventCreate & { published?: unknown };
  if (Object.keys(rest).length > 0) {
    try {
      await updateEvent(actor, row!.id, rest, { creating: true });
    } catch (err) {
      // 🛑 ONE CREATE MEANS ONE OUTCOME. A rejected field (an unknown category
      // is the reachable one) must not leave a half-filled event on the list
      // under a title nobody typed — the office would press Create again and
      // get two. The insert is undone and the error is the one they see; the
      // reminders go with it on the FK cascade.
      await db.delete(events).where(eq(events.id, row!.id));
      throw err;
    }
  }
  // A key's draft is on the trail; a person's is not (lib/audit-actions.ts).
  if (actor?.viaKey) await recordAudit({ actor, action: "event.draft_created", subjectLabel: clean, detail: { eventId: row!.id } });
  return { id: row!.id };
}

/**
 * NEXT YEAR'S EVENT, FROM THIS ONE (the first item in the Status… menu).
 *
 * 🛑 IT GOES THROUGH `createEvent`, NOT THROUGH ITS OWN INSERT. That buys the
 * whole of the create page's contract for free: one request that either commits
 * or leaves nothing, the category FK check, the rich-text sanitiser, the
 * picture-id check, the tier replace, and born-draft — `published` is typed out
 * of `EventCreate` and destructured off at run time, so a copy of a live event
 * cannot arrive on the public site without passing the Publish dialog.
 *
 * WHAT CARRIES, AND WHY — each is deliberate, not an accident:
 *
 * - **The dates carry, unchanged.** A duplicated event's date is almost always
 *   wrong, and there are only two ways to be wrong: last year's date, which is
 *   in the past and says so on the record and in the events list, or a date
 *   Harbour picked (creation's fallback is a week out), which is PLAUSIBLE and
 *   therefore the one that gets published. Visibly wrong beats plausibly wrong.
 *   Carrying both ends also keeps the event's LENGTH, which is real information
 *   somebody would otherwise retype.
 * - **The Zoom meeting does not, and neither does `joinUrl`.** The meeting is a
 *   real room booked for the old event (`zoom_meeting_id` is never copied — a
 *   draft has no meeting, and `syncEventMeeting` makes one when it publishes),
 *   and `joinUrl` is the link to a meeting hosted elsewhere. Copied, next year's
 *   event points at last year's room. `format` and `onlinePlatform` DO carry:
 *   the copy is online again, on the same platform.
 * - **Attachments do not**, and this one is not taste. The bytes live under
 *   `event-attachments/<the source event's id>/…`, and `updateEvent` deletes the
 *   object for any attachment removed from an event — so a copy holding the same
 *   keys would let somebody tidying the COPY delete the original's file.
 * - **The picture and the speakers' headshots do**, because those are ids into
 *   the shared file library. Nothing owns them, so nothing is broken by two
 *   events using one picture.
 * - **`bookingOpen` and `memberOnly` are not sent**: `updateEvent` derives both
 *   from the tiers. Sending them would read as intent and do nothing.
 * - **Reminders are not copied.** `createEvent` seeds the standard schedule
 *   (the attend reminder, and 3 weeks and 3 days to book where whoever copies
 *   it may add those), which is what any new event gets; nothing is scheduled
 *   while it is a draft.
 *
 * NO "CREATED" LINE IN THE TRAIL, as for any new event: the events verbs are a
 * short list on purpose (lib/audit-actions.ts), and "somebody made a draft" is
 * not what anyone opens the trail to find. Publishing it is audited. Its ticket
 * types do file a price change, from "not set", through `updateEvent`.
 */
export async function duplicateEvent(actor: Actor, id: string): Promise<{ id: string } | null> {
  if (!UUID_RE.test(id)) return null;
  await assertEventAccess(actor, id, "write");
  const src = await eventForAdmin(actor, id);
  if (!src) return null;
  const made = await createEvent(actor, {
    // Marked in the title, because the events list is the next thing the office
    // sees and two identical titles there is the failure this suffix prevents.
    // The slug is minted from it and de-duplicated by `uniqueEventSlug`.
    title: `${src.title} (copy)`,
    category: src.category,
    description: src.description,
    startsAtLocal: src.startsAtLocal,
    endsAtLocal: src.endsAtLocal,
    format: src.format,
    venueId: src.venueId,
    // The promise that it will be recorded, which is a promise about the new
    // event too. The RECORDINGS themselves belong to the old one and are not
    // copied — they are rows against its id and nothing here touches them.
    recordingAvailable: src.recordingAvailable,
    capacity: src.capacity,
    donationsEnabled: src.donationsEnabled,
    catered: src.catered,
    asksDietary: src.asksDietary,
    contactFormEnabled: src.contactFormEnabled,
    onlinePlatform: src.onlinePlatform,
    refundPolicy: asRefundPolicy(src.refundPolicy),
    // Every organiser: next year's is usually this year's people.
    organisers: src.organisers.map((o) => ({ memberId: o.id })),
    cpdHours: src.cpdHours,
    cpdActivityType: src.cpdActivityType,
    imageId: src.imageId,
    links: src.links,
    // The speakers carry too, but not through here: see below.
    // The linked people carry for the same reason the speakers do: next year's
    // conference is billed with this year's line-up until somebody changes it,
    // and a link is cheaper to remove than to rebuild from memory.
    people: src.people,
    // The name each is billed under here goes with them; the photo and paragraph are theirs already.
    personCards: src.personCards.map((c) => ({ memberId: c.memberId, shownName: c.shownName })),
    // Every field of every tier (lib/event-tiers.ts), in order, so the copy is
    // priced identically — `updateEvent` replaces the tier set wholesale and
    // re-derives the headline prices from it.
    //
    // An early rate's "N weeks before" carries, because it counts back from the
    // copy's own date. 🛑 A FIXED LAST DAY CARRIES AS THE SAME NUMBER OF WEEKS
    // BEFORE THE EVENT, so it follows the copy when it is re-dated. Dropped, it
    // would leave the copy's "Early bird" with no end, selling every place at the
    // early price until the day; copied as a day, it would close next year's rate
    // before the copy was published.
    //
    // The ids do NOT carry: they are this event's rows. `updateEvent` would claim
    // none of them for the copy anyway (`keptTypeIds`), but a copy is new types.
    tiers: src.tiers.map(({ id: _id, ...t }) => ({
      ...t,
      saleEndsOn: null,
      saleEndsWeeksBefore: t.saleEndsOn ? weeksBeforeEvent(t.saleEndsOn, src.startsAtLocal.slice(0, 10)) : (t.saleEndsWeeksBefore ?? null),
    })),
  });
  // 🛑 THE SPEAKERS ARE COPIED AS STORED, not saved through `updateEvent`. A
  // save needs an email on every guest speaker (lib/event-speakers.ts), so last
  // year's guests with no address would stop the copy. Copying is not saving:
  // they arrive exactly as they were, and the copy's editor then shows the
  // required-field error on each one without an email, which the first save of
  // its Details has to answer (every copy is edited: at least its dates). Each
  // guest with a person is a row on the copy's people list, the rest free text.
  if (src.speakers.length > 0)
    await db.transaction(async (tx) => {
      await tx.update(events).set({ speakers: src.speakers.filter((s) => !s.personId) }).where(eq(events.id, made.id));
      await setEventGuests(
        tx,
        made.id,
        src.speakers.flatMap((s) => (s.personId ? [{ personId: s.personId, name: s.name, bio: s.bio, imageId: s.imageId }] : [])),
      );
    });
  // And the call for proposals' questions, so next year's conference starts
  // from this year's form (docs/conference-proposals.md). A copy, never shared:
  // editing one year's questions must not rewrite the other's.
  const { copyEventProposalForm } = await import("./event-proposals.js");
  await copyEventProposalForm(actor, id, made.id);
  return made;
}

export type EventUpdate = {
  title?: string;
  category?: string;
  description?: string;
  startsAtLocal?: string;
  endsAtLocal?: string;
  format?: string;
  location?: string;
  recordingAvailable?: boolean;
  memberOnly?: boolean;
  bookingOpen?: boolean;
  publicPricePennies?: number | null;
  memberPricePennies?: number | null;
  venueId?: string | null;
  joinUrl?: string | null;
  contactFormEnabled?: boolean;
  donationsEnabled?: boolean;
  catered?: boolean;
  asksDietary?: boolean;
  onlinePlatform?: string | null;
  /** Anything but a known policy is refused, not stored. */
  refundPolicy?: string;
  /** Every organiser, in order. Whole list or nothing, like `people`: a person
   *  as `organisers` was read (`{ id }`), `{ memberId }`, or a bare id. */
  organisers?: ({ id: string } | { memberId: string } | string)[];
  /** How each linked speaker and host is billed on this event: the name shown
   *  and the paragraph (services/event-people.ts). */
  personCards?: { memberId: string; shownName: string; bio?: string }[];
  cpdHours?: number | null;
  cpdActivityType?: number | null;
  capacity?: number | null;
  published?: boolean;
  tiers?: {
    /** The id the type was read with; how a save keeps it (`keptTypeIds`).
     *  Omitted for a new type. */
    id?: string | null;
    label: string;
    pricePennies: number;
    audience?: "public" | "members";
    eligibility?: string | null;
    concession?: boolean;
    /** On a members' type only: for Society student members (lib/ticket-audience.ts). */
    studentMembersOnly?: boolean;
    maxPlaces?: number | null;
    saleEndsOn?: string | null;
    saleEndsWeeksBefore?: number | null;
  }[];
  links?: EventLink[];
  attachments?: EventAttachment[];
  /** Files to add to, and keys to take off, the list as it stands when the
   *  save writes: a whole list made earlier would drop, and delete, a file
   *  added meanwhile. */
  attachmentsAdd?: EventAttachment[];
  attachmentsRemove?: string[];
  /** A picture id from the file library, or null/"" to take the picture off. */
  imageId?: string | null;
  speakers?: EventSpeaker[];
  /** The linked members, in order. Whole list or nothing, like `speakers` and
   *  `tiers`: sending it replaces the set, and omitting it leaves it alone. */
  people?: { memberId: string; role?: string }[];
};

/** Update an event's fields and (if given) replace its ticket tiers. `assertEventAccess` decides who may. */
export async function updateEvent(
  actor: Actor,
  id: string,
  input: EventUpdate,
  // `draftOnly`: save only while the event is still a draft, or refuse with
  // these words. Checked under the event row's lock, with the people written
  // inside it, so nobody can publish between the check and the write.
  // `sameProgramme`: save only if the speakers and hosts are still these
  // (`programmeMark`), checked under the same lock.
  opts: { creating?: boolean; draftOnly?: string; sameProgramme?: string } = {},
): Promise<AdminEventFull | null> {
  if (!UUID_RE.test(id)) return null;
  await assertEventAccess(actor, id, "write");
  // A key that reads no names reads the programme without them, so it may not
  // send the programme back: it would save the blanks.
  if (input.speakers !== undefined && keyHides(actor, "basic")) throw new ServiceError("invalid", "This key can't change an event's speakers without Name and email.");
  // 🛑 `title`, `published` and the two price columns are read for the AUDIT, not
  // for the save — they are the "from" half of "changed from what, to what", and
  // after the update they no longer exist anywhere. Read here, before any write,
  // rather than in the audit block below: by then the row has already changed.
  const [existing] = await db
    .select({
      id: events.id,
      speakers: events.speakers,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      title: events.title,
      published: events.published,
      publicPricePennies: events.publicPricePennies,
      memberPricePennies: events.memberPricePennies,
      capacity: events.capacity,
      category: events.category,
    })
    .from(events)
    .where(eq(events.id, id))
    .limit(1);
  if (!existing) return null;

  // 🛑 NO TYPE MAY ALLOW MORE PLACES THAN THE EVENT HAS — the one rule on a
  // type's "At most N places". The limits need NOT add up to the total. Judged
  // on what the save leaves the event with, so lowering the capacity under a
  // type's limit is refused too, whichever of the two the request carried.
  if (input.tiers || input.capacity !== undefined) {
    const nextCapacity = input.capacity !== undefined ? (input.capacity != null && Number.isFinite(input.capacity) ? Math.max(0, Math.round(input.capacity)) : null) : existing.capacity;
    const nextTypes = input.tiers
      ? input.tiers.map((t) => ({ label: t.label.trim() || "Ticket", maxPlaces: normaliseMaxPlaces(t.maxPlaces) }))
      : await db.select({ label: eventTicketTypes.label, maxPlaces: eventTicketTypes.maxPlaces }).from(eventTicketTypes).where(eq(eventTicketTypes.eventId, id));
    const over = limitAboveTotal(nextTypes, nextCapacity);
    if (over) throw new ServiceError("invalid", `${over.label} can’t have more than the event’s ${nextCapacity} places.`);
  }

  // 🛑 BOOKINGS STAY OPEN UNTIL THE EVENT ENDS. An early rate ends; the
  // event's booking does not. A set of types in which every one has an end
  // would leave days before the event on which nobody could book it, so it is
  // refused.
  if (input.tiers && input.tiers.length > 0 && input.tiers.every((t) => hasSaleEnd(normaliseSaleEnd(t)))) {
    throw new ServiceError("invalid", "Leave one ticket type on sale until the event.");
  }

  // 🛑 BOOKING NEVER OPENS ON AN EVENT WITH NO TICKET TYPES, whichever way the
  // save comes: with `tiers` the derivation below decides; without them, an
  // explicit "open" on an event that has none is refused (`bookEvent` would
  // refuse every booking on it). A new event's seeded save is left alone.
  if (input.bookingOpen === true && !input.tiers && !opts.creating) {
    const [types] = await db.select({ n: count() }).from(eventTicketTypes).where(eq(eventTicketTypes.eventId, id));
    if (Number(types?.n ?? 0) === 0) throw new ServiceError("invalid", "Add a ticket type before opening booking.");
  }

  // Refused here, before anything is written, so a save over the limit changes
  // nothing rather than saving the fields and failing on the people.
  const nextPeople = input.people !== undefined ? cleanEventPeople(input.people) : undefined;
  if (nextPeople && nextPeople.length > MAX_EVENT_PEOPLE) throw new ServiceError("invalid", TOO_MANY_EVENT_PEOPLE);

  const patch: Record<string, unknown> = {};
  if (input.links !== undefined) patch.links = cleanLinks(input.links);
  // Pictures: shape first, then ONE library read for every id in the save.
  //
  // 🛑 A HEADSHOT ID IS INSIDE JSONB AND SO HAS NO FOREIGN KEY. The promotional
  // image has one and the database would refuse a bad id; the headshots have
  // nothing but this check, and an unchecked one is a permanently broken
  // picture on a public page. Anything not in the library is dropped rather
  // than refused — the save is a whole event and losing it over a picture that
  // was deleted in another tab is the worse failure.
  // 🛑 EVERY GUEST SPEAKER ON AN EVENT THAT HAS NOT ENDED NEEDS AN EMAIL, the
  // older ones included; on a past event only one added or changed does
  // (lib/event-speakers.ts, the rule the form applies too). "Ended" is judged
  // on the dates this save leaves the event with, so moving a past event into
  // the future brings its guests under the rule. Checked when the save carries
  // the speakers or the dates, which is the Details region, the only place the
  // programme is edited: a Tickets save or the Publish switch is not refused
  // over a guest's address it never showed.
  const nextSpeakers = input.speakers !== undefined ? cleanSpeakers(input.speakers) : undefined;
  if (nextSpeakers || input.startsAtLocal || input.endsAtLocal !== undefined) {
    const startsAt = input.startsAtLocal ? londonLocalToUtc(input.startsAtLocal) : existing.startsAt;
    const endsAt = input.endsAtLocal !== undefined ? (input.endsAtLocal ? londonLocalToUtc(input.endsAtLocal) : null) : existing.endsAt;
    const problems = speakerEmailErrors(nextSpeakers ?? existing.speakers ?? [], existing.speakers ?? [], { ended: eventHasPassed({ startsAt, endsAt }, new Date()) });
    // A key that reads no names is not told one in a refusal either.
    if (problems.size > 0) throw new ServiceError("invalid", keyHides(actor, "basic") ? SPEAKER_EMAIL_MISSING_UNNAMED : [...problems.values()][0]!);
  }
  if (input.imageId !== undefined || nextSpeakers) {
    const wantedImageId = input.imageId !== undefined ? (UUID_RE.test(input.imageId ?? "") ? input.imageId : null) : undefined;
    const real = await knownPictureIds([wantedImageId, ...(nextSpeakers ?? []).map((s) => s.imageId)]);
    if (wantedImageId !== undefined) patch.imageId = wantedImageId && real.has(wantedImageId) ? wantedImageId : null;
    if (nextSpeakers) patch.speakers = nextSpeakers.map((s) => ({ ...s, imageId: s.imageId && real.has(s.imageId) ? s.imageId : null }));
  }
  let removedAttachmentKeys: string[] = [];
  const filesChange = input.attachments !== undefined || input.attachmentsAdd !== undefined || input.attachmentsRemove !== undefined;
  if (input.title != null) patch.title = input.title.trim();
  if (input.category !== undefined) {
    // Validate against the fixed category list ("" → uncategorised). The key
    // the event already has passes too, so a save that sends it back unchanged
    // never fails on a legacy key outside the list.
    const slug = input.category?.trim() ?? "";
    // 🛑 A CONFERENCE ORGANISER CANNOT RE-FILE A CONFERENCE. Moving it out of
    // Conference would take it out of their own reach in the same save. (Another
    // event INTO Conference never gets here: the gate above refused them it.)
    if (!roleCan(actor, "events", "write") && slug !== CONFERENCE_CATEGORY) throw new ServiceError("forbidden", "A conference stays a conference.");
    if (slug === "") {
      patch.category = null;
    } else if (isEventCategory(slug) || slug === existing.category) {
      patch.category = slug;
    } else {
      throw new ServiceError("invalid", `Unknown event category “${slug}”.`);
    }
  }
  // 🛑 ALLOWLISTED ON WRITE, because the column is rendered with `set:html` on a
  // public page. Rich text only: plain text from an out-of-process API consumer
  // is stored as typed and ESCAPED at render (lib/event-description.ts), so
  // running it through the sanitiser here would mangle a legitimate "<20 places
  // left" while protecting nothing.
  if (input.description != null) patch.description = isRichDescription(input.description) ? sanitizeRichTextHtml(input.description) : input.description;
  if (input.startsAtLocal) patch.startsAt = londonLocalToUtc(input.startsAtLocal);
  if (input.endsAtLocal !== undefined) patch.endsAt = input.endsAtLocal ? londonLocalToUtc(input.endsAtLocal) : null;
  if (input.format != null) {
    if (!isEventFormat(input.format)) throw new ServiceError("invalid", "An event is online, in person or hybrid.");
    patch.format = input.format;
  }
  if (input.location != null) patch.location = input.location.trim();
  if (input.recordingAvailable != null) patch.recordingAvailable = input.recordingAvailable;
  if (input.memberOnly != null) patch.memberOnly = input.memberOnly;
  if (input.bookingOpen != null) patch.bookingOpen = input.bookingOpen;
  if (input.venueId !== undefined) patch.venueId = input.venueId || null;
  if (input.joinUrl !== undefined) patch.joinUrl = input.joinUrl?.trim() || null;
  if (input.contactFormEnabled != null) patch.contactFormEnabled = input.contactFormEnabled;
  if (input.donationsEnabled != null) patch.donationsEnabled = input.donationsEnabled;
  // Asking is only ever on for a catered event: turning catering off turns it
  // off too, and asking cannot be switched on without catering.
  if (input.catered != null) patch.catered = input.catered;
  if (input.asksDietary != null) patch.asksDietary = input.asksDietary;
  if (patch.catered === false) patch.asksDietary = false;
  // Only a known platform, and only where it means anything. An in-person event
  // keeps null; an unknown string is refused rather than stored, so the editor's
  // select and event-zoom's "is this ours to create" test read the same set.
  if (input.onlinePlatform !== undefined) {
    patch.onlinePlatform = input.onlinePlatform && isOnlinePlatform(input.onlinePlatform) ? input.onlinePlatform : null;
  }
  if (input.refundPolicy !== undefined && isRefundPolicy(input.refundPolicy)) patch.refundPolicy = input.refundPolicy;
  if (input.publicPricePennies !== undefined) patch.publicPricePennies = input.publicPricePennies != null && Number.isFinite(input.publicPricePennies) ? Math.max(0, Math.round(input.publicPricePennies)) : null;
  if (input.memberPricePennies !== undefined) patch.memberPricePennies = input.memberPricePennies != null && Number.isFinite(input.memberPricePennies) ? Math.max(0, Math.round(input.memberPricePennies)) : null;
  if (input.cpdHours !== undefined) patch.cpdHours = input.cpdHours != null && Number.isFinite(input.cpdHours) && input.cpdHours > 0 ? input.cpdHours : null;
  if (input.cpdActivityType !== undefined) patch.cpdActivityType = input.cpdActivityType != null && input.cpdActivityType >= 1 && input.cpdActivityType <= 8 ? input.cpdActivityType : null;
  if (input.capacity !== undefined) patch.capacity = input.capacity != null && Number.isFinite(input.capacity) ? Math.max(0, Math.round(input.capacity)) : null;
  if (input.published != null) patch.published = input.published;

  // Keep the listing headline prices (member/standard) in sync with the tiers.
  //
  // 🛑 AN EXPLICIT `bookingOpen` WINS OVER THE DERIVATION; the derivation
  // governs only the silent case. Held here, before the `Object.assign` below,
  // which would overwrite it: `deriveFromTiers` returns `bookingOpen:
  // tiers.length > 0`, and the Tickets tab sends `bookingOpen` AND `tiers` on
  // every save, so without this the switch could never be turned off on a
  // bookable event, and "Announced, pricing TBC" would be unreachable.
  //
  // Where the caller says nothing, the create page's seeded tiers open booking
  // and an event whose last tier is deleted closes.
  const explicitBookingOpen = input.bookingOpen ?? undefined;
  if (input.tiers) {
    // Tiers are the single pricing model — headline prices, member-only and
    // bookability all derive (no separate switches to fall out of sync).
    // `concession` has to travel with the tier here, not just into the insert:
    // this is the mapping that feeds the STORED headline prices, and dropping the
    // flag here would let a concession set the public price.
    const tiers = input.tiers.map((t) => ({
      // `Number.isFinite` for the same reason the INSERT below has it: these are
      // the figures `deriveFromTiers` reduces into the stored headline prices, and
      // `Math.max(0, Math.round(NaN))` is NaN. Without the guard a malformed price
      // would reach `events.public_price_pennies` while the tier row, guarded,
      // stores a clean 0 — the listing and the ticket disagreeing about the price.
      pricePennies: Number.isFinite(t.pricePennies) ? Math.max(0, Math.round(t.pricePennies)) : 0,
      audience: t.audience === "members" ? ("members" as const) : ("public" as const),
      concession: t.audience === "members" ? false : t.concession === true,
      studentMembersOnly: t.audience === "members" && t.studentMembersOnly === true,
      // And its end, for the same reason: an early rate is kept out of the
      // stored pair (`lasting`), so dropping the end here would put it back.
      ...normaliseSaleEnd(t),
    }));
    Object.assign(patch, deriveFromTiers(tiers));
    // Put the caller's own answer back. Only `bookingOpen`: the headline prices
    // and `memberOnly` have no switch and are derived facts, so nothing else in
    // that object has an explicit half to restore.
    //
    // 🛑 AN EXPLICIT ANSWER CAN CLOSE BOOKING, NEVER OPEN IT ON AN UNPRICED
    // EVENT. The Tickets tab sends `bookingOpen` AND `tiers` on every save, so
    // deleting the last tier with the switch still on would save `bookingOpen:
    // true` against no tiers: a switch saying "open" over an event nobody can
    // book (`bookEvent` refuses that state).
    if (explicitBookingOpen !== undefined) patch.bookingOpen = explicitBookingOpen && tiers.length > 0;
  }

  // `location` is a derived display label: "Online" for online events, else
  // the selected venue's full address — never a freetext mishmash.
  const [current] = await db.select({ format: events.format, venueId: events.venueId }).from(events).where(eq(events.id, id)).limit(1);
  const nextFormat = (patch.format as string | undefined) ?? current?.format ?? "online";
  const nextVenueId = (patch.venueId !== undefined ? (patch.venueId as string | null) : current?.venueId) ?? null;
  if (nextFormat === "online") {
    patch.venueId = null;
    patch.location = "Online";
  } else if (nextVenueId) {
    const [v] = await db.select().from(venues).where(eq(venues.id, nextVenueId)).limit(1);
    if (v) patch.location = venueLabel(v);
  }

  // Fields + the tier write are one unit: a crash mid-write must not leave the
  // event with its price columns updated (derived into `patch`) but its old
  // tiers — or, worse, with no tiers at all.
  await db.transaction(async (tx) => {
    // 🛑 THE EVENT ROW IS LOCKED BEFORE ITS TYPES ARE TOUCHED, the lock every
    // booking on the event queues on (`noRoom`). A booking resolves its type and
    // writes the type's id onto the seat under that lock, so a save that removed
    // the type between the two would leave the insert pointing at a deleted row.
    // Taken explicitly rather than left to the UPDATE below, which happens only
    // when `patch` has something in it.
    if (input.tiers) await tx.select({ id: events.id }).from(events).where(eq(events.id, id)).for("update");
    // 🛑 THE FILE LIST IS READ UNDER THE SAME LOCK IT IS WRITTEN UNDER: what is
    // taken off it here is deleted for good once this commits.
    if (filesChange) {
      const [row] = await tx.select({ attachments: events.attachments }).from(events).where(eq(events.id, id)).for("update");
      const had = row?.attachments ?? [];
      const off = new Set(input.attachmentsRemove ?? []);
      const listed = input.attachments !== undefined ? cleanAttachments(input.attachments, id) : had;
      const next = cleanAttachments([...listed, ...(input.attachmentsAdd ?? [])].filter((a) => !off.has(a.key)), id);
      if (input.attachmentsAdd?.some((a) => !next.some((n) => n.key === a.key))) throw new ServiceError("invalid", "An event holds at most 10 files.");
      patch.attachments = next;
      const keep = new Set(next.map((a) => a.key));
      removedAttachmentKeys = had.map((a) => a.key).filter((k) => !keep.has(k) && eventAttachmentMime(id, k) !== null);
    }
    if (opts.sameProgramme !== undefined) {
      await tx.select({ id: events.id }).from(events).where(eq(events.id, id)).for("update");
      if ((await programmeMark(id, tx)) !== opts.sameProgramme) throw new ServiceError("invalid", "The speakers or hosts changed while this was being published: try again.");
    }
    if (opts.draftOnly) {
      const [now] = await tx.select({ published: events.published, cancelledAt: events.cancelledAt }).from(events).where(eq(events.id, id)).for("update");
      const [booked] = await tx.select({ n: count() }).from(eventTickets).where(eq(eventTickets.eventId, id));
      const [proposed] = await tx.select({ n: count() }).from(eventProposals).where(eq(eventProposals.eventId, id));
      if (!now || now.published || now.cancelledAt || (booked?.n ?? 0) > 0 || (proposed?.n ?? 0) > 0) throw new ServiceError("invalid", opts.draftOnly);
      existing.published = false;
    }
    // Each guest speaker with an email is a person, on the event's people list,
    // and only the rest stay in `speakers` (`saveGuestSpeakers`). In here so a
    // save that fails makes nobody.
    if (patch.speakers) patch.speakers = await saveGuestSpeakers(tx, actor, id, patch.speakers as EventSpeaker[]);
    if (Object.keys(patch).length > 0) await tx.update(events).set(patch).where(eq(events.id, id));
    if (input.tiers) {
      const rows = input.tiers.map((t, i) => ({
        eventId: id,
        label: t.label.trim() || "Ticket",
        pricePennies: Number.isFinite(t.pricePennies) ? Math.max(0, Math.round(t.pricePennies)) : 0,
        audience: t.audience === "members" ? ("members" as const) : ("public" as const),
        eligibility: t.eligibility?.trim() || null,
        // Only a public tier can be a concession — a members tier already is
        // the member rate, so flagging it would remove the member half of
        // the headline pair for no reason.
        concession: t.audience === "members" ? false : t.concession === true,
        // Only a members' type can be for student members: the flag narrows a
        // members' rate, and on a public one it would mean nothing.
        studentMembersOnly: t.audience === "members" && t.studentMembersOnly === true,
        maxPlaces: normaliseMaxPlaces(t.maxPlaces),
        // Every column is written on every save, kept rows included: an end
        // the editor did not send is an end removed.
        ...normaliseSaleEnd(t),
        position: i,
      }));
      // 🛑 KEPT, NOT RE-CREATED. Tickets are counted by their type's id
      // (`event_tickets.ticket_type_id`), so a type the save keeps must keep its
      // row: matched by id, then by label (lib/event-tiers.ts `keptTypeIds`).
      // Only the types the save no longer sends are deleted, and their tickets
      // survive it (ON DELETE SET NULL), keeping the label they were booked under.
      const existing = await tx
        .select({ id: eventTicketTypes.id, label: eventTicketTypes.label })
        .from(eventTicketTypes)
        .where(eq(eventTicketTypes.eventId, id))
        .orderBy(asc(eventTicketTypes.position), asc(eventTicketTypes.id));
      const kept = keptTypeIds(existing, input.tiers.map((t, i) => ({ id: t.id, label: rows[i]!.label })));
      const keptIds = new Set(kept.filter((k): k is string => k != null));
      const gone = existing.filter((e) => !keptIds.has(e.id)).map((e) => e.id);
      if (gone.length > 0) await tx.delete(eventTicketTypes).where(inArray(eventTicketTypes.id, gone));
      for (const [i, typeId] of kept.entries()) {
        if (typeId) await tx.update(eventTicketTypes).set(rows[i]!).where(eq(eventTicketTypes.id, typeId));
      }
      const added = rows.filter((_, i) => kept[i] == null);
      if (added.length > 0) await tx.insert(eventTicketTypes).values(added);
    }
    if (opts.draftOnly) {
      if (nextPeople) await setEventPeople(id, nextPeople, tx);
      if (input.personCards !== undefined) await setEventPersonCards(id, cleanPersonCards(input.personCards), tx);
    }
  });

  // The linked members, in their own transaction rather than inside the one
  // above. They are not part of the fields/tiers invariant — a price derived
  // from tiers that did not land is a wrong number on the public page, while
  // links that did not land are last save's links and pressing Save again fixes
  // it. `setEventPeople` is itself atomic, which is the part that matters.
  // The hosts first, then the speakers: a person can be both, on one row
  // (services/event-organisers.ts).
  if (input.organisers !== undefined) await setEventOrganisers(id, cleanEventOrganisers(input.organisers));
  if (nextPeople && !opts.draftOnly) await setEventPeople(id, nextPeople);
  if (input.personCards !== undefined && !opts.draftOnly) await setEventPersonCards(id, cleanPersonCards(input.personCards));

  // The trail. AFTER the transaction, for the same reason the attachment bytes
  // are dropped after it: a save that rolled back did not happen, and an audit
  // line saying it did is worse than none.
  //
  // 🛑 COMPARED, NOT ASSUMED. The editor sends the whole form on every save, so
  // `published` and the prices arrive on saves that changed neither — recording
  // on "the field was present" would file a publication every time somebody
  // fixed a typo, and the entry that matters would be buried in its own noise.
  // 🛑 NO `subjectId`. It is a FOREIGN KEY TO MEMBERS (migration 0104: "the
  // member affected where there is one"), so an event id there violates the
  // constraint — and recordAudit swallows its own errors, so the entry would
  // simply never appear while every test of the surrounding behaviour still
  // passed. The event id goes in `detail`, exactly as site-pages.ts carries
  // `pageId` and journal-issue-build.ts carries `buildId`.
  const auditTitle = ((patch.title as string | undefined) ?? existing.title) || "Untitled event";
  const nextPublished = patch.published !== undefined ? (patch.published as boolean) : existing.published;
  if (nextPublished !== existing.published) {
    await recordAudit({
      actor,
      action: nextPublished ? "event.published" : "event.unpublished",
      subjectLabel: auditTitle,
      detail: { eventId: id },
    });
  } else if (actor?.viaKey && !nextPublished && !opts.creating) {
    // 🛑 A KEY'S CHANGE TO A DRAFT IS ON THE TRAIL, by whichever route it came;
    // a person's draft saves are not.
    await recordAudit({ actor, action: "event.draft_changed", subjectLabel: auditTitle, detail: { eventId: id, fields: Object.keys(input) } });
  }

  // Both routes into a price change land in `patch`: the tiers (through
  // deriveFromTiers) and the two headline fields an API consumer can set
  // directly. Reading the patch rather than the input catches both with one test.
  const nextPublic = patch.publicPricePennies !== undefined ? (patch.publicPricePennies as number | null) : existing.publicPricePennies;
  const nextMember = patch.memberPricePennies !== undefined ? (patch.memberPricePennies as number | null) : existing.memberPricePennies;
  if (nextPublic !== existing.publicPricePennies || nextMember !== existing.memberPricePennies) {
    const detail: Record<string, unknown> = {};
    // Only the half that moved. An unchanged price restated beside a changed one
    // makes the reader work out which is which.
    if (nextPublic !== existing.publicPricePennies) detail.standard = `${auditPrice(existing.publicPricePennies)} → ${auditPrice(nextPublic)}`;
    if (nextMember !== existing.memberPricePennies) detail.member = `${auditPrice(existing.memberPricePennies)} → ${auditPrice(nextMember)}`;
    await recordAudit({ actor, action: "event.ticket_prices_changed", subjectLabel: auditTitle, detail });
  }

  // Drop the bytes of attachments removed in this save — only now the row is
  // committed, so a rolled-back save never deletes a still-referenced file.
  for (const key of removedAttachmentKeys) await deleteObject(key);

  // Reminders' send times are relative to the start, and only fire for a
  // published event — so (re)schedule when either changes. Stale queued jobs
  // recognise the change and no-op.
  if (patch.startsAt instanceof Date || patch.published !== undefined) {
    const { syncEventReminders } = await import("./event-reminders.js");
    await syncEventReminders(id);
  }

  // Zoom: create the meeting once an online event is published, and keep its
  // time/title in step when either changes. Dormant-safe + best-effort — it never
  // fails the save. Also backfill links for anyone who booked before the meeting
  // existed (an event published after bookings opened).
  if (patch.startsAt instanceof Date || patch.published !== undefined || patch.title !== undefined || patch.format !== undefined || patch.endsAt !== undefined || patch.onlinePlatform !== undefined) {
    const { syncEventMeeting, backfillEventRegistrations } = await import("./event-zoom.js");
    await syncEventMeeting(id);
    await backfillEventRegistrations(id);
  }

  // The speakers and hosts' details, once each: when the event has just been
  // published, or somebody was added to one that is. After the Zoom sync, so a
  // meeting made now is in the email as a joining link. The ledger makes a save
  // that changes neither send nothing. Best-effort: never fails the save.
  if (patch.published === true || (nextPublished && (nextPeople || input.organisers !== undefined || patch.speakers))) {
    try {
      const { sendSpeakerBriefings } = await import("./event-speaker-emails.js");
      await sendSpeakerBriefings(id);
    } catch (err) {
      console.warn(`event ${id}: the speakers' details were not sent`, err);
    }
  }

  return getEventForAdmin(actor, id);
}

/**
 * The description as the admin editor loads it, which `DetailsTab` also
 * renders with `dangerouslySetInnerHTML`. Rich text is sanitised on READ as
 * well as on write: a WordPress-imported plain description whose text starts
 * with literal `<p ` passes `isRichDescription` without ever having been
 * through the editor. Legacy plain text is left exactly as `descriptionToHtml`
 * makes it (escaped already), so the editor's re-serialisation still matches
 * (see the note in `getEventForAdmin`). Exported for tests.
 */
export function descriptionForAdmin(stored: string | null | undefined): string {
  // Asked of the STORED value: `descriptionToHtml` turns plain text into
  // `<p>`s, which would then pass the test too.
  const html = descriptionToHtml(stored);
  return isRichDescription(stored) ? sanitizeRichTextHtml(html) : html;
}

/** A single event with all editable fields (incl. ticket tiers), for the admin editor. */
/**
 * The event as its editor reads it. For a key, the programme's and the
 * organisers' names and emails need Name and email, and who is a member
 * Membership (`forKey`, lib/api-key-grants.ts).
 */
export async function getEventForAdmin(actor: Actor, id: string, now: Date = new Date()): Promise<AdminEventFull | null> {
  const event = await eventForAdmin(actor, id, now);
  if (!event) return null;
  return {
    ...event,
    speakers: forKey(actor, event.speakers, { basic: ["name", "email"] }),
    people: forKey(actor, event.people, { basic: ["name"] }),
    organisers: forKey(actor, event.organisers, { basic: ["name", "email"], membership: ["member"] }),
  };
}

/** Live places on the event holding their own Zoom link. */
async function zoomLinkHolders(eventId: string): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt), isNotNull(eventTickets.zoomJoinUrl)));
  return r?.n ?? 0;
}

/** The event in full, whoever asks: what a duplicate is copied from. */
async function eventForAdmin(actor: Actor, id: string, now: Date = new Date()): Promise<AdminEventFull | null> {
  if (!UUID_RE.test(id)) return null;
  await assertEventAccess(actor, id, "read");
  const [row] = await db.select().from(events).where(eq(events.id, id)).limit(1);
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    category: row.category ?? "",
    // 🛑 HTML, ALWAYS — this is the editor's read, and the editor is Tiptap.
    // Converting HERE rather than in the island is what keeps the component's
    // state and the editor's document byte-identical; a mismatch re-seeds the
    // document on every render and throws the caret to the top. It is also the
    // lazy migration: open a legacy event, save it, and the row is HTML from
    // then on. Nothing has to be converted in bulk.
    //
    // 🛑 A SECOND THING DEPENDS ON THIS, AND IT IS NOT OBVIOUS FROM HERE. The
    // record's "discard your changes?" confirm compares the edit draft against
    // the record, and `description` is in that comparison. Tiptap's `onUpdate`
    // writes to the draft, so the moment this string stops matching what the
    // editor re-serialises, opening the editor dirties the draft with nobody at
    // the keyboard and Cancel starts accusing people of edits the form made.
    // The caret symptom above would return at the same time, but the confirm
    // would be the one that loses somebody's work. See the note on `dirtyOn` in
    // admin/EventDetail.tsx before moving this conversion anywhere.
    description: descriptionForAdmin(row.description),
    startsAtLocal: toLocalInput(row.startsAt),
    endsAtLocal: toLocalInput(row.endsAt),
    format: row.format,
    location: row.location ?? "",
    recordingAvailable: row.recordingAvailable,
    memberOnly: row.memberOnly,
    bookingOpen: row.bookingOpen,
    capacity: row.capacity,
    publicPricePennies: row.publicPricePennies,
    memberPricePennies: row.memberPricePennies,
    venueId: row.venueId,
    joinUrl: row.joinUrl,
    contactFormEnabled: row.contactFormEnabled,
    donationsEnabled: row.donationsEnabled,
    catered: row.catered,
    asksDietary: eventAsksDietary(row),
    // Both gates — the office's switch and the server's credentials — so the
    // editor describes what will actually happen, not what the env alone allows.
    zoomLive: await zoomLive(),
    zoomMeetingId: row.zoomMeetingId,
    zoomLinkHolders: row.zoomMeetingId && row.startsAt.getTime() > now.getTime() ? await zoomLinkHolders(row.id) : 0,
    recordingBuyers: await recordingBuyerCount(row.id),
    onlinePlatform: row.onlinePlatform,
    refundPolicy: asRefundPolicy(row.refundPolicy),
    cpdHours: row.cpdHours,
    cpdActivityType: row.cpdActivityType,
    published: row.published,
    cancelled: row.cancelledAt != null,
    cancellationReason: row.cancellationReason,
    status: eventSaleOver(row, now) ? "Past" : "Upcoming",
    tiers: await ticketTiersFor(row.id),
    links: row.links ?? [],
    attachments: row.attachments ?? [],
    imageId: row.imageId,
    speakers: await eventGuests(row.id, row.speakers),
    people: await eventPeopleForEditor(row.id),
    personCards: await eventPersonCardsForEditor(row.id),
    organisers: await eventOrganisersForEditor(row.id),
    proposalsFormId: row.proposalsFormId,
    proposalsCloseOn: row.proposalsCloseOn,
  };
}

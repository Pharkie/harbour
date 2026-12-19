import { and, asc, count, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { eventSaleOver } from "../lib/event-attendance.js";
import { ACCESS_NEEDS_MAX } from "../lib/access-needs.js";
import { UUID_RE } from "../lib/ids.js";
import { MAX_DONATION_PENNIES, MIN_DONATION_PENNIES } from "../lib/donations.js";
import { contributions, erasedPeople, eventTicketTypes, eventTickets, events, members, type EventSpeaker } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { setEventGuests, type GuestRow } from "./event-people.js";
import { type Actor } from "./authz.js";
import { ticketTypeOf } from "./event-ticket-type.js";
import { isCurrentMember, isCurrentStudentMember } from "./membership-check.js";
import { asksDeclaration } from "../lib/ticket-audience.js";
import { committeeTicketScope } from "./settings.js";
import { saleLastDay, saleOver } from "../lib/event-tiers.js";
import { excoCompApplies } from "../lib/event-comp.js";
import { bookableBy } from "../lib/event-price.js";
import { withoutTitle } from "../lib/member-name.js";
import { closeEarlierCheckout, isStripeConfigured } from "./stripe.js";
import { isOnExco } from "./committee.js";
import { cleanDietary, eventAsksDietary } from "../lib/dietary.js";
import { londonDayKey } from "../lib/format.js";
import { isEmailAddress } from "../lib/email-address.js";
import { ticketTiersFor } from "./events-tiers.js";

// Booking a place: what a person already holds, the room left, finding or
// making the person, and releasing an unpaid booking. Re-exported by
// `services/events.ts`.

// ── Public event booking ─────────────────────────────────────────────────────

/**
 * A seat that is BOOKED, as opposed to held: free, comped or paid. A paid place
 * whose money is still `pending` is a hold while its buyer is on Stripe's page
 * (lib/event-seat-hold.ts). It takes a place from the count, but nobody has
 * bought it, so it is not "already booked" and does not use up the member
 * rate. A seat with no money row at all (an office-made place) is booked.
 */
const notJustHeld = () => or(isNull(eventTickets.contributionId), ne(contributions.status, "pending"));

/**
 * What THIS person already holds for this event: how many live places, and when
 * they first booked. The detail page asks it beside `ticketCountFor`, so the
 * panel shows a "you're booked" state rather than offering "Register · free" to
 * someone already booked.
 *
 * Cancelled tickets are excluded: they hold no seat, and someone who cancelled
 * and came back is booking, not re-booking. So is a place still held for
 * payment (`notJustHeld`), unless `countHolds` asks for it: the seat hold's
 * "still want to come?" is not sent to somebody on Stripe's page for a second
 * booking.
 *
 * The places they are IN, and the places they paid for that somebody else is
 * in (an older booking of several places; `bookEvent` takes one). Either
 * way they are coming, which is all the committee's free place and the seat
 * hold's "still want to come?" ask of it.
 */
export async function ownTicketsFor(
  eventId: string,
  memberId: string | null | undefined,
  opts: { countHolds?: boolean; conn?: BookingTx | typeof db } = {},
): Promise<{ count: number; firstBookedAt: Date | null }> {
  if (!memberId || !UUID_RE.test(eventId)) return { count: 0, firstBookedAt: null };
  const rows = await (opts.conn ?? db)
    .select({ createdAt: eventTickets.createdAt })
    .from(eventTickets)
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(
      and(
        eq(eventTickets.eventId, eventId),
        or(eq(eventTickets.memberId, memberId), eq(contributions.memberId, memberId)),
        isNull(eventTickets.cancelledAt),
        opts.countHolds ? undefined : notJustHeld(),
      ),
    )
    .orderBy(asc(eventTickets.createdAt));
  return { count: rows.length, firstBookedAt: rows[0]?.createdAt ?? null };
}

/**
 * Does this person already hold a booked place at a members' rate on this
 * event? A member takes the member rate once per event: a second booking is at
 * the standard rate. Asked by `bookEvent`, and by the event page so the booking
 * panel does not offer the member rate a second time. A cancelled place gives
 * it back, and a place only held for payment never took it (`notJustHeld`).
 */
export async function holdsMemberRate(
  eventId: string,
  memberId: string | null | undefined,
  /** `countHolds`: a place held for payment counts too. Asked by `bookEvent`
   *  alone, so a second tab cannot open a second member-rate Session while the
   *  first is unpaid; the event page and the "back out" path leave it off. */
  opts: { countHolds?: boolean; conn?: BookingTx | typeof db } = {},
): Promise<boolean> {
  if (!memberId || !UUID_RE.test(eventId)) return false;
  const [row] = await (opts.conn ?? db)
    .select({ id: eventTickets.id })
    .from(eventTickets)
    .innerJoin(eventTicketTypes, eq(eventTicketTypes.id, ticketTypeOf()))
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(
      and(
        eq(eventTickets.eventId, eventId),
        eq(eventTickets.memberId, memberId),
        isNull(eventTickets.cancelledAt),
        // Both members' audiences: a student members' type is
        // `audience: "members"` too (lib/ticket-audience.ts), so a place at
        // either uses up the member rate for this event.
        eq(eventTicketTypes.audience, "members"),
        opts.countHolds ? undefined : notJustHeld(),
      ),
    )
    .limit(1);
  return row != null;
}

/** This member's own unpaid member-rate holds on the event: the ticket money
 *  ids, each a place held while its buyer is on Stripe's page. */
async function ownMemberRateHolds(conn: BookingTx, eventId: string, memberId: string): Promise<{ id: string; hasSession: boolean; createdAt: Date }[]> {
  const rows = await conn
    .select({ id: contributions.id, metadata: contributions.metadata, createdAt: contributions.createdAt })
    .from(eventTickets)
    .innerJoin(eventTicketTypes, eq(eventTicketTypes.id, ticketTypeOf()))
    .innerJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(
      and(
        eq(eventTickets.eventId, eventId),
        eq(eventTickets.memberId, memberId),
        isNull(eventTickets.cancelledAt),
        eq(eventTicketTypes.audience, "members"),
        eq(contributions.status, "pending"),
      ),
    );
  const byId = new Map(rows.map((r) => [r.id, { id: r.id, hasSession: typeof r.metadata?.checkoutSessionId === "string", createdAt: r.createdAt }]));
  return [...byId.values()];
}

/** How long a hold with no Checkout Session recorded is taken to be a press
 *  still opening one. Opening a Session takes about a second. */
const NEW_HOLD_GRACE_MS = 60_000;

/** Release a hold whose Stripe page is closed: the seat, its money and any gift
 *  carried by the same Session. Reuses the seat-hold release, which touches
 *  nothing settled. */
async function releaseHold(conn: BookingTx, ticketContributionId: string): Promise<void> {
  const [c] = await conn.select({ metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, ticketContributionId)).limit(1);
  const sessionId = typeof c?.metadata?.checkoutSessionId === "string" ? c.metadata.checkoutSessionId : null;
  const ids = [ticketContributionId];
  if (sessionId) {
    const sameSession = await conn
      .select({ id: contributions.id })
      .from(contributions)
      .where(and(eq(contributions.status, "pending"), sql`${contributions.metadata}->>'checkoutSessionId' = ${sessionId}`));
    for (const r of sameSession) if (!ids.includes(r.id)) ids.push(r.id);
  }
  const { releaseExpiredBooking } = await import("./event-seat-hold.js");
  await releaseExpiredBooking(ids, { sessionId, via: "cancel" });
}

/** A published event's slug, for the routes that know it only by id. */
export async function publishedEventSlug(eventId: string): Promise<string | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [row] = await db
    .select({ slug: events.slug })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.published, true)))
    .limit(1);
  return row?.slug ?? null;
}

/**
 * Live places taken per ticket type, keyed by the type's ID, so a type renamed
 * after people booked it keeps their places. Which type a ticket is comes from
 * the one rule in services/event-ticket-type.ts; a ticket that belongs to no type
 * now (its type was removed) counts in the total and under no type. Cancelled
 * tickets hold no place, as everywhere else.
 */
export async function bookedByTypeFor(eventId: string): Promise<Record<string, number>> {
  if (!UUID_RE.test(eventId)) return {};
  const typeId = ticketTypeOf();
  const rows = await db
    .select({ typeId, n: count(eventTickets.id) })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)))
    .groupBy(typeId);
  const by: Record<string, number> = {};
  for (const r of rows) if (r.typeId != null) by[r.typeId] = Number(r.n);
  return by;
}

/**
 * Is there NO room for one more place? "full" when the event's total is
 * out, "type_full" when the ticket type's "At most N places" is, null when both
 * have room. The total is asked first: when both are out, the room is the bigger
 * fact. A null type asks about the total only.
 *
 * Also answers WHICH type the booking is for, as this read sees the rows: the
 * one with the id it was offered under, or, when a save has removed that row
 * since, the first by position with its label. That is the id the seat is
 * written with, so a booking can only ever point at a type that exists under
 * its lock. Null when the event has no such type.
 *
 * 🛑 `lock` TAKES THE EVENT ROW `FOR UPDATE`, and that is the whole of the
 * concurrency guarantee. Every booking on the event queues on that one row, and
 * so does every save of its types (`updateEvent`), so the count below runs only
 * after the booking or save ahead has committed — two cannot both see the last
 * place as free, and a type cannot vanish between being read and being written
 * onto a seat. It is the event row rather than the type's because the total and
 * the type have to be judged by the same count.
 *
 * 🛑 THE TYPE IS COUNTED BY ID (services/event-ticket-type.ts), not by the label
 * the tickets carry: a type renamed after people booked it still has their
 * places taken.
 */
async function noRoom(
  conn: BookingTx | typeof db,
  eventId: string,
  ticket: { id?: string | null; label: string } | null,
  lock = false,
): Promise<{ refused: "full" | "type_full" | null; typeId: string | null }> {
  const evQuery = conn.select({ capacity: events.capacity }).from(events).where(eq(events.id, eventId));
  const [ev] = lock ? await evQuery.for("update") : await evQuery;
  if (!ev) return { refused: null, typeId: null };
  const [type] = ticket
    ? await conn
        .select({ id: eventTicketTypes.id, maxPlaces: eventTicketTypes.maxPlaces })
        .from(eventTicketTypes)
        .where(
          and(
            eq(eventTicketTypes.eventId, eventId),
            ticket.id ? or(eq(eventTicketTypes.id, ticket.id), eq(eventTicketTypes.label, ticket.label)) : eq(eventTicketTypes.label, ticket.label),
          ),
        )
        .orderBy(...(ticket.id ? [desc(sql`${eventTicketTypes.id} = ${ticket.id}`)] : []), asc(eventTicketTypes.position), asc(eventTicketTypes.id))
        .limit(1)
    : [];
  const typeId = type?.id ?? null;
  const typeLimit = type?.maxPlaces ?? null;
  if (ev.capacity == null && typeLimit == null) return { refused: null, typeId };
  const [taken] = await conn
    .select({
      all: sql<number>`count(*)::int`,
      ofType: typeId ? sql<number>`(count(*) filter (where ${ticketTypeOf()} = ${typeId}))::int` : sql<number>`0`,
    })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));
  if (ev.capacity != null && Number(taken?.all ?? 0) + 1 > ev.capacity) return { refused: "full", typeId };
  if (typeLimit != null && Number(taken?.ofType ?? 0) + 1 > typeLimit) return { refused: "type_full", typeId };
  return { refused: null, typeId };
}

/** Tickets already booked for an event (the capacity check, "No places available").
 *  Cancelled bookings don't hold a seat — that's the point of cancelling one. */
export async function ticketCountFor(eventId: string): Promise<number> {
  const [row] = await db
    .select({ n: count(eventTickets.id) })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));
  return Number(row?.n ?? 0);
}

export type BookResult =
  | {
      ok: true;
      /** Nothing to pay: a free ticket AND no donation added. */
      free: boolean;
      /** The place's price, at the tier's own rate. */
      pricePennies: number;
      /** What is actually OWED for the place: its price, or nothing for a comp.
       *  This, not `pricePennies`, is what the contribution holds and what the
       *  route must send to Checkout: an ExCo member's comped place is a £0
       *  contribution, and Stripe rejects a £0 line item. */
      chargeablePennies: number;
      ticket: string;
      contributionId: string | null;
      /** The optional gift added to this booking — its own contribution, paid by
       *  the same Checkout Session. Null when none was added. */
      donationContributionId?: string | null;
      donationPennies?: number;
      /** The place's id, as a list. Returned so the caller that opens Checkout
       *  can hand the booking straight back to `releaseUnpaidBooking` when
       *  Stripe will not take the money — the alternative is finding the seat
       *  again by its contribution, which is a nullable FK and so is a guess. */
      ticketIds: string[];
    }
  | {
      ok: false;
      reason:
        | "not_found"
        | "past"
        | "cancelled"
        | "members_only"
        /** A student members' rate, and the booker is not a current member on
         *  a training tier (lib/ticket-audience.ts). */
        | "student_members_only"
        /** A declared rate, and the booker did not tick that they are eligible. */
        | "needs_declaration"
        | "bad_ticket"
        /** The member's earlier Checkout turned out to be paid: they already
         *  hold the place. */
        | "already_booked"
        /** Stripe could not say whether their earlier Checkout was paid. */
        | "payment_unavailable"
        | "need_contact"
        /** A signed-out booker's email fails `isEmailAddress`. */
        | "bad_email"
        /** A signed-out booker's name is longer than `ATTENDEE_NAME_MAX`. */
        | "bad_name"
        | "full"
        /** Room in the event, none left in THIS ticket type's "At most N
         *  places". Its own code because "fully booked" would be untrue. */
        | "type_full"
        /** The chosen ticket type's last day on sale has gone (an early rate).
         *  Its own code because the event is still on sale at its other rates. */
        | "sale_ended"
        | "booking_closed"
        | "payments_not_live"
        | "bad_donation"
        | "donations_off";
    };

/** The longest name a signed-out booker may give (the booking form's `maxLength`). */
export const ATTENDEE_NAME_MAX = 200;

type BookingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Has this ticket type's sale ended, asked of the rows as the transaction sees
 * them. The same resolution every read uses (`saleLastDay`), against the event's
 * date as stored, so an organiser who moved either a moment ago is obeyed. The
 * type is the one `noRoom` resolved under the same lock, by id.
 */
async function saleEndedFor(conn: BookingTx | typeof db, typeId: string, now: Date): Promise<boolean> {
  const [row] = await conn
    .select({ saleEndsOn: eventTicketTypes.saleEndsOn, saleEndsWeeksBefore: eventTicketTypes.saleEndsWeeksBefore, startsAt: events.startsAt })
    .from(eventTicketTypes)
    .innerJoin(events, eq(events.id, eventTicketTypes.eventId))
    .where(eq(eventTicketTypes.id, typeId))
    .limit(1);
  return row != null && saleOver({ onSaleUntil: saleLastDay(row, londonDayKey(row.startsAt)) }, londonDayKey(now));
}

/** Find the person for a booking email, or create a lightweight one (no membership,
 *  no marketing consent). Dedupes on the canonical (lower-cased) email — the app's
 *  one-person-per-email identity key — so a booker is the same person across events,
 *  and a booking under an already-known email links to that existing person.
 *
 *  🛑 THE MATCH COMES FIRST, and it is the whole reason this is one function:
 *  a regular non-member attendee who booked six events would otherwise be
 *  six contacts, and the People list would be describing a crowd that does not
 *  exist.
 *
 *  A person created here is filed as a CONTACT — the third value of
 *  `filing_state`, which is defined as somebody with no membership, ever
 *  (migration 0115). The column defaults to 'member', so it is set here: a
 *  booker is not a Society member, and filing one as such puts them on the wrong
 *  side of every count that reads the filing axis. */
export async function findOrCreatePerson(tx: BookingTx, email: string, name: string | null): Promise<string> {
  const normalised = email.trim().toLowerCase();
  const [existing] = await tx.select({ id: members.id }).from(members).where(and(eq(members.email, normalised), isNull(members.deletedAt))).limit(1);
  if (existing) return existing.id;
  // 🛑 NEVER A DELETED RECORD. The losing side of a merge still holds an
  // address (tombstoned, but a row with an `email`), and a seat on it is a
  // booking nobody can see, merge or erase. The unique index on
  // `members.email` still refuses a second row with an address a deleted
  // record holds, so a booking under one fails whole rather than seating
  // anybody on the wrong person.
  // 🛑 THE NAME AS TYPED IS THE NAME (`full_name`), title and all: "Dr Ada
  // Nkemelu" is what the Society calls her. The first name is the first word
  // AFTER a title (`withoutTitle`, lib/member-name.ts), because it is what a
  // letter opens "Dear" with.
  // 🛑 NO NAME TYPED IS NO NAME HELD: never the front of the address, which
  // every later email would greet them by ("Dear jane.doe1987,"). An empty
  // first name opens their emails with a neutral greeting instead
  // (lib/system-email-templates.ts `fillTemplate`), and the attendee list
  // calls them "Guest" (services/event-attendees.ts).
  const trimmed = (name ?? "").trim().replace(/\s+/g, " ");
  const parts = trimmed ? withoutTitle(trimmed).split(" ") : [];
  const firstName = parts[0] ?? "";
  const lastName = parts.slice(1).join(" ");
  // marketingOptIn defaults TRUE on members; force false — a booker hasn't consented.
  const [created] = await tx
    .insert(members)
    .values({ email: normalised, fullName: trimmed || null, firstName, lastName, marketingOptIn: false, filingState: "contact" })
    .returning({ id: members.id });
  return created!.id;
}

/**
 * THE PERSON A GUEST SPEAKER IS: People records people of every kind. One
 * guest, one answer, found by the address through the booking's own
 * `findOrCreatePerson`: a live person with it, else a new contact. A link the
 * editor sends back is not asked: the editor shows each guest the address on
 * their record, so the address finds the same person.
 *
 * - 🛑 NO EMAIL, NO PERSON. `members.email` is required, so a guest without an
 *   address stays free text until somebody adds one, and is never matched by
 *   name. Only a past event can hold one (lib/event-speakers.ts).
 * - 🛑 NOT SOMEBODY WHO WAS ERASED. Their address typed in again must not make
 *   the person again; the importer asks the same tombstone (`erased_people`).
 *   Nor an address a deleted record still holds, which a merge's tombstoned
 *   address never is.
 * - A person made here is filed "Person added" by whoever saved the speaker,
 *   in the same transaction, as `createMember` files one: a hold card names
 *   who made a record from that row (`madeBy`, services/agent-events-changes.ts).
 */
async function personForGuest(tx: BookingTx, actor: Actor, eventId: string, guest: { name: string; email?: string | null }): Promise<string | null> {
  const email = (guest.email ?? "").trim().toLowerCase();
  if (!email) return null;
  // Live or not: a DELETED record still holding the address would make the
  // unique index refuse the new contact, and fail the whole save with it.
  const [holder] = await tx.select({ id: members.id, deletedAt: members.deletedAt }).from(members).where(eq(members.email, email)).limit(1);
  if (holder) return holder.deletedAt ? null : holder.id;
  const { emailFingerprint } = await import("./member-erase.js");
  const [erased] = await tx.select({ id: erasedPeople.id }).from(erasedPeople).where(eq(erasedPeople.emailSha256, emailFingerprint(email))).limit(1);
  if (erased) return null;
  const made = await findOrCreatePerson(tx, email, guest.name);
  const { recordAuditIn } = await import("./audit.js");
  await recordAuditIn(tx, { actor, action: "member.created", subjectId: made, subjectLabel: guest.name.trim() || email, detail: { eventId } });
  return made;
}

/**
 * Save an event's guest speakers: each one `personForGuest` finds a person for
 * becomes a row on the event's people list (`setEventGuests`), billed as
 * given. Returns the rest, in the order given, for `events.speakers`: the
 * free text, every guest with no person.
 *
 * 🛑 ONE PERSON, ONE ROW: a second guest with an address already on this list
 * stays free text, billed as typed.
 *
 * Not a staff action: `by` is who a person made here is filed as made by; the
 * caller (`updateEvent`, `addProposalToSpeakers`) has asserted its gate.
 */
export async function saveGuestSpeakers(tx: BookingTx, by: Actor, eventId: string, speakers: readonly EventSpeaker[]): Promise<EventSpeaker[]> {
  const free: EventSpeaker[] = [];
  const rows: GuestRow[] = [];
  for (const s of speakers) {
    const found = await personForGuest(tx, by, eventId, s);
    if (found && !rows.some((r) => r.personId === found)) rows.push({ personId: found, name: s.name, bio: s.bio, imageId: s.imageId });
    else {
      const { personId: _link, ...text } = s;
      free.push(text);
    }
  }
  await setEventGuests(tx, eventId, rows);
  return free;
}

/**
 * Book a place on an event. Public (members and non-members can book). Records an
 * `event_tickets` row + a `contributions` row (type event_ticket): free tickets
 * settle immediately; paid tickets are recorded `pending` until the Checkout
 * webhook settles them. A member's booking links to their account; otherwise we
 * capture name + email.
 */
export async function bookEvent(
  actor: Actor,
  eventId: string,
  input: {
    ticketLabel: string;
    attendeeName?: string;
    attendeeEmail?: string;
    donationPennies?: number;
    /** The booker's access or communication needs for this event (§85). Stored on
     *  their place; a member's own record wins where they have the field filled in
     *  (lib/access-needs.ts decides, in one place). */
    accessNeeds?: string;
    /** Dietary notes for this place. Kept only when the event asks
     *  (lib/dietary.ts); ignored otherwise, so nothing is stored unasked. */
    dietaryRequirements?: string;
    /** The booker ticked that they are eligible for a declared rate. Required
     *  for one (lib/ticket-audience.ts `asksDeclaration`), stored as when. */
    eligibilityDeclared?: boolean;
  },
): Promise<BookResult> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  const [ev] = await db.select().from(events).where(and(eq(events.id, eventId), eq(events.published, true))).limit(1);
  if (!ev) return { ok: false, reason: "not_found" };
  if (ev.cancelledAt) return { ok: false, reason: "cancelled" };
  if (!ev.bookingOpen) return { ok: false, reason: "booking_closed" };
  // On sale until the event ENDS (lib/event-attendance.ts eventLiveUntil): a place
  // bought while it is under way gets its joining link at once.
  if (eventSaleOver(ev, new Date())) return { ok: false, reason: "past" };

  // 🛑 Two different questions, two variables.
  //
  // `memberId` is WHO IS BOOKING: the account a seat is linked to, the record an
  // email is stamped from, the person whose committee badge is checked. A former
  // member, a contact made by an earlier booking and a staff account all have
  // one.
  //
  // `isMember` is WHAT THEY ARE ENTITLED TO: a paid-up membership
  // (services/membership-check.ts). Price follows membership, not role, so
  // `isCurrentMember` gives staff nothing; asking `memberId` would sell a former
  // member the members' rate and then refuse them the public tier below.
  const memberId = actor?.id ?? null;
  const isMember = await isCurrentMember(actor);
  if (ev.memberOnly && !isMember) return { ok: false, reason: "members_only" };

  // One place per booking. A full event says "full" ahead of every other
  // refusal below; the authority is the recount under the event's row lock
  // inside the transaction, which is what stops a concurrent pair both taking
  // the last place (`noRoom`).
  if (ev.capacity != null && (await noRoom(db, eventId, null)).refused) {
    return { ok: false, reason: "full" };
  }

  // Tiers are the single pricing model: no tiers → not bookable yet.
  const tiers = await ticketTiersFor(eventId);
  if (tiers.length === 0) return { ok: false, reason: "booking_closed" };
  const tier = tiers.find((t) => t.label === input.ticketLabel);
  if (!tier) return { ok: false, reason: "bad_ticket" };
  // An early rate whose last day has gone. Asked BEFORE the audience check,
  // because `bookableBy` counts an ended type as nobody's and would otherwise
  // answer "members only" about a rate that has simply closed. The transaction
  // asks again as it writes the seat.
  const today = londonDayKey(new Date());
  if (saleOver(tier, today)) return { ok: false, reason: "sale_ended" };
  // Audience enforcement (the UI greys ineligible tiers; the server is the
  // authority).
  //
  // 🛑 The rule is `bookableBy`'s (lib/event-price.ts), called rather than
  // restated, so the screen and the server cannot enforce different rulings
  // (a concession is about means, not membership: a member may book "Student /
  // unwaged").
  //
  // The two reason codes stay distinct because they are different refusals: a
  // visitor reaching for a members' tier is told what membership is for, and a
  // member reaching for the standard rate has simply picked the wrong row.
  //
  // 🛑 THE MEMBER RATE ONCE PER EVENT. A member who already holds a place at a
  // members' rate here books again as a non-member would: the standard rate
  // (or a concession, which is open to anybody), never a second member rate.
  // Members-only events still ask the real membership, above.
  //
  // 🛑 A STUDENT MEMBERS' RATE IS CHECKED AGAINST THE ACCOUNT: a current
  // membership on a training tier (`hasCurrentStudentMembership`). Asked only
  // where the event has such a rate, so no other booking pays for the query.
  const memberRate = isMember && !(await holdsMemberRate(eventId, memberId));
  const isStudent = isMember && tiers.some((t) => t.studentMembersOnly) && (await isCurrentStudentMember(actor));
  // A student rate with no places left is no longer theirs, and the public rate
  // opens to them (lib/event-price.ts `bookableBy`). Counted only for a student
  // member who may still have the member rate.
  const fullStudentRates = new Set<string>();
  if (memberRate && isStudent) {
    for (const t of tiers) if (t.studentMembersOnly && (await noRoom(db, eventId, t)).refused) fullStudentRates.add(t.label);
  }
  const eligible = bookableBy(tiers, memberRate, today, isStudent, (t) => fullStudentRates.has(t.label));
  if (!eligible(tier)) {
    if (tier.audience === "members" && !isMember) return { ok: false, reason: "members_only" };
    if (tier.studentMembersOnly && !isStudent) return { ok: false, reason: "student_members_only" };
    return { ok: false, reason: "bad_ticket" };
  }
  // A declared rate: anybody may book it who says they are eligible, and the
  // saying is the tick. Nothing else is checked; the door may ask for proof.
  const declaredAt = asksDeclaration(tier) ? (input.eligibilityDeclared === true ? new Date() : null) : null;
  if (asksDeclaration(tier) && !declaredAt) return { ok: false, reason: "needs_declaration" };
  const pricePennies = tier.pricePennies;
  const ticketLabel = tier.label;
  // The type's own "At most N places", early for the same reason as the total
  // above; the transaction asks again under the lock.
  const typeRoom = (await noRoom(db, eventId, tier)).refused;
  if (typeRoom) return { ok: false, reason: typeRoom };

  // ── The ExCo comp ──────────────────────────────────────────────────────────
  // Serving on the Executive Committee makes event tickets free. That is the
  // whole benefit: they pay their membership subscription like anybody else
  // (docs/roles.md).
  //
  // Applied automatically rather than as a "Committee £0" ticket an organiser
  // adds per event, so nobody has to remember it and no £0 tier has to be kept
  // out of the headline price.
  //
  // ONE place per EVENT: a committee member who books again pays for the second
  // place, as anyone else would; read off the badge alone, the comp would be
  // free places one booking at a time. `ownTicketsFor` excludes cancelled
  // tickets, so someone who cancels and rebooks gets the comp back.
  //
  // 🛑 Independent of membership status: the comp follows the COMMITTEE SEAT,
  // the price follows the MEMBERSHIP, so a lapsed subscription does not withdraw
  // it. It looks like the tier pricing above and is not; do not "fix" it to
  // match. (The Society-administered UKCP renewal, by contrast, does require a
  // current membership: services/accreditation.ts.)
  //
  // 🛑 How far it reaches is a setting (Events → Event settings → Booking),
  // defaulting to `except_conferences`. The vocabulary and the rule are in
  // `lib/event-comp.ts`, which the booking panel reads too, so the ladder and
  // the ledger cannot disagree. Where the comp does not reach, a committee
  // member pays what their membership entitles them to (the audience checks
  // above).
  //
  // The category test comes FIRST because it is the cheap one: an excluded event
  // asks neither the committee table nor the ticket table.
  let compPlaces =
    memberId && excoCompApplies(ev.category, await committeeTicketScope()) && (await isOnExco(memberId)) && (await ownTicketsFor(eventId, memberId)).count === 0
      ? 1
      : 0;

  const name = input.attendeeName?.trim() || null;
  let email = input.attendeeEmail?.trim() || null;
  // A signed-out attendee must give a contact email so we can confirm/seat them.
  if (!memberId && !email) return { ok: false, reason: "need_contact" };
  // 🛑 A signed-out booking makes or finds a PERSON by this address and emails
  // it, so junk text must not become a People record or a send, and the name a
  // new contact is greeted by is capped as the Gift Aid declarant's is (book.ts).
  if (!memberId && !isEmailAddress(email!)) return { ok: false, reason: "bad_email" };
  if (!memberId && name && name.length > ATTENDEE_NAME_MAX) return { ok: false, reason: "bad_name" };
  // A signed-in member's no-JS booking posts no email input, but the seat's
  // attendee_email is how the attendee list recognises THE BOOKER'S OWN seat
  // (record access needs win there and only there). Stamp it from the record.
  if (memberId && !email) {
    const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
    email = m?.email ?? null;
  }

  // Access needs. Trimmed and capped here rather than at the form: this is a
  // free-text field on a public endpoint, and the cap is a storage sanity
  // bound, not a limit on what somebody may tell us.
  const bookerNeeds = input.accessNeeds?.trim().slice(0, ACCESS_NEEDS_MAX) || null;
  const bookerDietary = eventAsksDietary(ev) ? cleanDietary(input.dietaryRequirements) : null;

  // An optional gift added to the booking. It is a DONATION, not part of the
  // ticket price: its own row in the ledger, its own type, and it goes to the
  // general fund (an event page carries no fund context, and the bursary is a
  // memorial fund people give to on purpose).
  const donationPennies = Math.round(input.donationPennies ?? 0);
  // The EVENT decides whether it asks (events.donations_enabled). The form only
  // shows the field where it's on, and this is the authority behind that: a
  // hand-made POST can't attach a gift to an AGM that never invited one.
  if (donationPennies > 0 && !ev.donationsEnabled) return { ok: false, reason: "donations_off" };
  if (donationPennies !== 0 && (!Number.isFinite(donationPennies) || donationPennies < MIN_DONATION_PENNIES || donationPennies > MAX_DONATION_PENNIES)) {
    return { ok: false, reason: "bad_donation" };
  }

  // Dormant-until-keys, honestly: a PAID booking records nothing and promises
  // nothing until Stripe can actually take the payment. Free RSVPs stay real.
  // A donation is money too, so a gift on a FREE ticket needs Stripe just as much:
  // the alternative is a booking that quietly drops what someone meant to give.
  // What is owed is the place's price, or nothing where it is the committee's
  // free place.
  let chargeablePennies = compPlaces > 0 ? 0 : pricePennies;
  if ((chargeablePennies > 0 || donationPennies > 0) && !isStripeConfigured()) return { ok: false, reason: "payments_not_live" };

  // One transaction: the contribution (the money record) and the ticket (the
  // seat) must both exist or neither — a crash between them would otherwise
  // orphan a payment with no seat, or seat someone with no payment record.
  const written = await db.transaction(async (tx) => {
    // 🛑 ONE PERSON AT A TIME PER EVENT. The member rate and the committee's free
    // place are each once per member per event, decided by a read above and
    // written here, so two presses (two tabs) would both pass the read. The
    // advisory lock queues them: the second asks again below, after the first
    // has committed. Taken before the event's row lock, always in this order.
    if (memberId) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`book:${eventId}:${memberId}`}, 0))`);
    // 🛑 ONE MEMBER-RATE HOLD PER PERSON AND EVENT, and a retry is not refused.
    // An earlier unpaid member-rate hold (a second tab, or Back from Stripe's
    // page, which releases nothing) has its Stripe page closed first, as the
    // recording and fee paths do (`closeEarlierCheckout`): paid, it is settled
    // and this is a second member rate; unknown, nobody is charged twice on a
    // guess; clear, the hold is released and this booking carries on.
    if (memberId && tier.audience === "members") {
      for (const hold of await ownMemberRateHolds(tx, eventId, memberId)) {
        const holdId = hold.id;
        // 🛑 A hold with NO Session recorded is either abandoned or a press still
        // between booking and opening Checkout (a double-click, a second tab).
        // Releasing the second would open Checkout against deleted rows, so a
        // young one is unknown; an older one is abandoned and is clear.
        if (!hold.hasSession && Date.now() - hold.createdAt.getTime() < NEW_HOLD_GRACE_MS) return { refused: "payment_unavailable" as const };
        const earlier = await closeEarlierCheckout(holdId);
        if (earlier === "paid") return { refused: "already_booked" as const };
        if (earlier === "unknown") return { refused: "payment_unavailable" as const };
        await releaseHold(tx, holdId);
      }
      if (await holdsMemberRate(eventId, memberId, { conn: tx })) return { refused: "bad_ticket" as const };
    }
    // The comp is asked again too. If the other press took it (its row is
    // written settled, so the plain read sees it), this press is an ordinary
    // booking at the tier's price, as a second sequential press already is.
    if (compPlaces > 0 && (await ownTicketsFor(eventId, memberId, { conn: tx })).count > 0) {
      compPlaces = 0;
      chargeablePennies = pricePennies;
      if (chargeablePennies > 0 && !isStripeConfigured()) return { refused: "payments_not_live" as const };
    }
    // 🛑 THE ROOM IS COUNTED HERE, UNDER THE EVENT'S ROW LOCK, BEFORE ANYTHING
    // IS WRITTEN. The checks above answer early; this one is the authority:
    // every booking on this event queues on its row and counts after the one
    // ahead of it has committed.
    //
    // 🛑 THE EARLY RATE IS ASKED AGAIN HERE TOO, AFTER THE LOCK, as the seat is
    // written, so a booking cannot be seated at a rate whose last day passed,
    // or was brought forward, while it was being made. Same precedence as the
    // early answers: full, then the rate's end, then the type's own limit.
    const { refused, typeId } = await noRoom(tx, eventId, tier, true);
    if (refused === "full") return { refused: "full" as const };
    if (typeId && (await saleEndedFor(tx, typeId, new Date()))) return { refused: "sale_ended" as const };
    if (refused) return { refused };

    // Resolve the booker to a PERSON. A signed-in member is themselves; a
    // signed-out booker becomes a lightweight person (find-or-create by email) so
    // attendees carry one identity across events and are reachable by the attend
    // reminder / attendee messages. No membership is created — they're a person,
    // not a Society member (excluded from every member-only surface by having no
    // membership), and NOT marketing-opted-in (they only consent by opting in).
    const personId = memberId ?? (email ? await findOrCreatePerson(tx, email, name) : null);

    const [contribution] = await tx
      .insert(contributions)
      .values({
        memberId: personId,
        type: "event_ticket",
        amountPennies: chargeablePennies,
        status: chargeablePennies > 0 ? "pending" : "succeeded",
        // `comp` is stamped so the ledger can tell a committee comp from an event
        // that was free for everyone — two very different £0s.
        metadata: { eventId, ticket: ticketLabel, ...(compPlaces > 0 ? { comp: "exco", compPlaces } : {}) },
      })
      .returning({ id: contributions.id });

    const [ticket] = await tx
      .insert(eventTickets)
      .values({
        eventId,
        memberId: personId,
        contributionId: contribution?.id ?? null,
        attendeeName: name,
        attendeeEmail: email,
        // Both: the label as booked is what the ticket displays, and the
        // type's id is what it is counted by (services/event-ticket-type.ts).
        // The id is the one `noRoom` resolved under the lock above, so it
        // names a row that exists.
        ticketType: ticketLabel,
        ticketTypeId: typeId,
        accessNeeds: bookerNeeds,
        dietaryRequirements: bookerDietary,
        eligibilityDeclaredAt: declaredAt,
        pricePennies: chargeablePennies,
      })
      .returning({ id: eventTickets.id });

    // The gift rides the same transaction as the seat: a donation recorded for a
    // booking that failed to exist would be money owed against nothing.
    let donationId: string | null = null;
    if (donationPennies > 0) {
      const [donation] = await tx
        .insert(contributions)
        .values({
          memberId: personId,
          type: "donation",
          amountPennies: donationPennies,
          status: "pending",
          metadata: { fund: "general", eventId },
        })
        .returning({ id: contributions.id });
      donationId = donation?.id ?? null;
    }
    return { refused: null, contributionId: contribution?.id ?? null, ticketIds: ticket ? [ticket.id] : [], donationContributionId: donationId };
  });
  if (written.refused !== null) return { ok: false, reason: written.refused };
  const { contributionId, ticketIds, donationContributionId } = written;

  // Zoom: give this booker their OWN join link. After the transaction and
  // best-effort — a Zoom problem must never cost someone their seat. No-op while
  // Zoom is dormant or the event has no meeting (they get the shared link).
  if (ticketIds.length > 0) {
    const { registerTicketHolder } = await import("./event-zoom.js");
    for (const id of ticketIds) await registerTicketHolder(id);
  }

  // Booked, so off this event's waiting list if they were on it.
  const { leaveWaitingListOnBooking } = await import("./event-waiting-list.js");
  await leaveWaitingListOnBooking(eventId, ticketIds);

  // `free` is about what is OWED, not what the tier costs — otherwise a comped
  // committee place (a £0 contribution against a £65 tier) is handed to Stripe
  // Checkout for nothing, which it refuses.
  return { ok: true, free: chargeablePennies === 0 && donationPennies === 0, pricePennies, chargeablePennies, ticket: ticketLabel, contributionId, donationContributionId, donationPennies, ticketIds };
}

/**
 * Undo a booking whose payment could never be started.
 *
 * 🛑 If no-one can book, no-one can book. `bookEvent` writes the seat and the
 * `pending` money BEFORE anybody asks Stripe for a Checkout Session, because
 * the Session is built FROM the contribution ids. When Stripe refuses (an
 * outage, a rate limit, an unknown `price_…` id) the route is holding a booking
 * nobody can pay for, and must not report a place.
 *
 * DELETED rather than stamped `cancelled_at`: a cancelled ticket is a real seat
 * somebody had, and shows in the attendee list and the office's view of the
 * event. This seat existed for one HTTP request, no money moved and no email
 * went out, so its record is the audit line below, which makes a run of
 * outages countable without ghost attendees.
 *
 * 🛑 The whole booking, including a comped place inside it: a committee
 * member's £0 seat with a £10 gift is one press, and the Session that failed
 * carried the gift. They book again and the comp is still theirs
 * (`ownTicketsFor` counts seats, and this leaves none).
 *
 * Not undone: the lightweight person `findOrCreatePerson` may have created for
 * a signed-out booker. A contact with no seat blocks nothing, and booking again
 * reuses the same row.
 */
export async function releaseUnpaidBooking(
  actor: Actor,
  eventId: string,
  booking: Extract<BookResult, { ok: true }>,
  /** Stripe's own word for why, from `CheckoutResult` — `stripe_error`,
   *  `no_session_url`, `not_found`… Recorded, never shown. */
  stripeReason: string,
): Promise<void> {
  // Their personal Zoom link must not outlive the seat it belongs to. Before the
  // delete, because it reads the ticket row. Best-effort and dormant-safe, like
  // every other Zoom call in this file.
  const { revokeTicketRegistration } = await import("./event-zoom.js");
  for (const id of booking.ticketIds) await revokeTicketRegistration(id);

  // Both lines: the ticket and the gift. A Gift Aid declaration attached to the
  // gift goes with it — `gift_aid_declarations.contribution_id` is ON DELETE
  // CASCADE — which is the right answer, because a declaration for a donation
  // nobody made is a claim we must never file with HMRC.
  const moneyIds = [booking.contributionId, booking.donationContributionId].filter((id): id is string => !!id);
  // One transaction, the mirror of the one that wrote them: a seat left behind
  // with its money gone is exactly the orphan `bookEvent`'s own transaction
  // exists to prevent.
  await db.transaction(async (tx) => {
    if (booking.ticketIds.length > 0) await tx.delete(eventTickets).where(inArray(eventTickets.id, booking.ticketIds));
    // Seats first: `contribution_id` is ON DELETE SET NULL, so the other order
    // would quietly detach the seats it is about to remove.
    if (moneyIds.length > 0) await tx.delete(contributions).where(inArray(contributions.id, moneyIds));
  });

  // Guarded rather than assumed: the seats above are removed by id and need no
  // event, so a caller holding a malformed one still gets the release — only the
  // trail loses the title it would have named.
  const [ev] = UUID_RE.test(eventId) ? await db.select({ title: events.title, slug: events.slug }).from(events).where(eq(events.id, eventId)).limit(1) : [];
  await recordAudit({
    actor,
    action: "event.booking_payment_unavailable",
    // The event, the way every other `event.*` verb names it — `subject_id` is a
    // foreign key to `members`, so an event id cannot go in it.
    subjectLabel: ev?.title ?? null,
    // 🛑 THE TICKET AND THE REASON, AND NOBODY'S EMAIL. The entry's job is to
    // make an outage countable — "is booking broken, and for what" — not to file
    // the person who was refused. Same rule as the join's verb.
    detail: { eventId, slug: ev?.slug ?? null, ticket: booking.ticket, reason: stripeReason },
  });
}

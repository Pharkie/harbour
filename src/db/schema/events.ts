import { sql } from "drizzle-orm";
import { boolean, check, customType, date, index, integer, jsonb, pgEnum, pgTable, real, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import type { EventNoteAudience } from "../../lib/event-notes.js";

import { contributions } from "./billing.js";
import { emailCampaigns } from "./email.js";
import { forms, formSubmissions } from "./forms.js";
import { members } from "./members.js";
import { siteFiles } from "./website.js";

/** Postgres `tsvector`; never read back, matched inside Postgres (site search). */
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => "tsvector" });

/** A captioned external link shown under an event's description (e.g. a motion
 *  form, a booking page). Display-only ordered list — no relational queries —
 *  so it lives as JSONB on the event, not a child table. */
export type EventLink = { text: string; url: string };
/** A file attached to an event (e.g. a nomination/motion form PDF). The bytes
 *  live in object storage (storage.ts); JSONB holds only the pointer + metadata. */
export type EventAttachment = { key: string; name: string; mime: string; size: number };
/**
 * A guest speaker at an event: their name, the paragraph about them, and a
 * headshot from the one file library (a `site_files` uuid, or null).
 *
 * 🛑 ONLY THE FREE TEXT IS STORED HERE: the guests with no person. A guest with
 * an email is a person, matched or made on every save (`saveGuestSpeakers`,
 * services/events.ts), and is their row on `event_people` (below), which
 * carries the same billing. Free text with an email is rare: an address a
 * deleted record holds or the erasure tombstone names, or one already on the
 * list.
 *
 * `email`: how the Society reaches a guest speaker. Required on every guest
 * speaker of an upcoming event (lib/event-speakers.ts); an older speaker on a
 * past event may lack it. Never shown publicly: the public page builds its own
 * speaker view without it.
 *
 * `personId`: not stored here. A guest as the editor holds one carries their
 * person's id (`eventGuests`, services/event-people.ts); the save finds the
 * person from the address.
 */
export type EventSpeaker = { name: string; bio: string; imageId: string | null; email?: string; personId?: string };

/**
 * A PERSON on an event's programme, with the role they are there in: a member
 * picked from People (a speaker or a host, billed by their record), or a guest
 * speaker with an email, billed by their own name, paragraph and headshot. The
 * event names the person and the person's record names the event. The role
 * vocabulary is client-safe, in `lib/event-people.ts`, because the admin
 * picker needs it too.
 *
 * A row per person per event — one person cannot both speak and host the same
 * event, which is a pill with two roles on it and nothing the Society has asked for.
 * `position` is the order the event page lists them in, the members and the
 * guests each in their own.
 */
export const eventPersonRole = pgEnum("event_person_role", ["speaker", "host"]);

/**
 * Reusable venues — in practice the Society uses a small, recurring set. Managed in
 * the admin (add/remove); events reference one when in-person/hybrid. "Online"
 * is a format, not a venue.
 */
export const venues = pgTable("venues", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Provenance for the WP migration (e.g. "wp:venue:815"); idempotent re-import. */
  sourceRef: text("source_ref"),
  name: text("name").notNull(),
  address: text("address"),
  city: text("city"),
  postcode: text("postcode"),
  /** Google Maps (or any maps) link — shown next to the address on in-person events. */
  mapsUrl: text("maps_url"),
  active: boolean("active").notNull().default(true),
});

/** Events (workshops, the annual conference). Prices live per ticket type, in
 *  `event_ticket_types`. */
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Provenance for the WP migration (e.g. "wp:event:33617"); idempotent re-import. */
    sourceRef: text("source_ref"),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    /** Event kind (drives the listing tag): a key of EVENT_CATEGORY_LABEL in
     *  lib/format.ts, or null. */
    category: text("category"),
    description: text("description"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    /** How it's attended: 'in_person' | 'online' | 'hybrid'. */
    format: text("format").notNull().default("online"),
    /** Venue (in person) or platform (online), e.g. "Regent's University" / "Zoom". */
    location: text("location"),
    /** Whether the event page promises a recording afterwards. */
    recordingAvailable: boolean("recording_available").notNull().default(false),
    /** null = unlimited capacity. */
    capacity: integer("capacity"),
    /** The recording is on sale (services/event-recording-sales.ts): its price,
     *  and a member's price. Null price = not on sale. On sale from when the
     *  event ends. */
    recordingPricePennies: integer("recording_price_pennies"),
    recordingMemberPricePennies: integer("recording_member_price_pennies"),
    memberOnly: boolean("member_only").notNull().default(false),
    /** False = visible but not yet bookable (e.g. conference announced, pricing TBC). */
    bookingOpen: boolean("booking_open").notNull().default(true),
    /** The venue for in-person/hybrid events; null when online (or unknown legacy). */
    venueId: uuid("venue_id").references(() => venues.id, { onDelete: "set null" }),
    /** Online meeting link (Zoom/Teams/Meet) — for attendees, never shown publicly.
     *  The SHARED fallback: used when Zoom is dormant, and for the host (who can't
     *  be registered). Per-person links live on the ticket. */
    joinUrl: text("join_url"),
    /** The Zoom meeting Harbour created for this online event (docs/zoom-integration.md).
     *  The UUID keys the past-meeting participant report — a numeric id only ever
     *  resolves to the most recent occurrence. Null while Zoom is dormant. */
    zoomMeetingId: text("zoom_meeting_id"),
    zoomMeetingUuid: text("zoom_meeting_uuid"),
    /** The meeting's own joining link, for the speakers' and hosts' emails. */
    zoomJoinUrl: text("zoom_join_url"),
    /** When Harbour last read Zoom's participant report for the meeting. Zoom's
     *  record decides attendance only once it has been read
     *  (lib/event-attendance.ts `zoomRecordDecides`). */
    zoomReportReadAt: timestamp("zoom_report_read_at", { withTimezone: true }),
    /** Live attendee count for the "happening now" surfaces, maintained from the
     *  join/leave webhooks and cleared when the meeting ends. `zoomLiveUpdatedAt`
     *  lets a stale count be ignored if a webhook is ever missed. */
    zoomLiveParticipants: integer("zoom_live_participants"),
    zoomLiveUpdatedAt: timestamp("zoom_live_updated_at", { withTimezone: true }),
    /** The event was called off. NOT the same as unpublishing: people have booked,
     *  so the public page says so plainly and attendees are told. Soft, so the
     *  record (and its money) survives. */
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancellationReason: text("cancellation_reason"),
    /** Per-event "contact the organiser" form on the public page (e.g. the conference). */
    contactFormEnabled: boolean("contact_form_enabled").notNull().default(false),
    /** Invite an optional donation at checkout. On by default: the ask is
     *  ordinary, and whoever sets the event up turns it off where it doesn't
     *  belong, such as an AGM, a supervision group or a bereavement workshop. */
    donationsEnabled: boolean("donations_enabled").notNull().default(true),
    /** The Society supplies the food (lib/dietary.ts). Any kind of event. */
    catered: boolean("catered").notNull().default(false),
    /** Booking asks each place for dietary notes, and the speakers are
     *  sent a link to give theirs. Only ever true on a catered event: the save
     *  turns it off with `catered` (services/events.ts `updateEvent`). */
    asksDietary: boolean("asks_dietary").notNull().default(false),
    /** Which platform an online event runs on — 'zoom' | 'teams' | 'meet' |
     *  'other' (lib/event-platforms.ts). NULL for in-person events. Zoom is the
     *  one Harbour integrates with: it creates the meeting and gives each
     *  attendee their own link. */
    onlinePlatform: text("online_platform"),
    /** What a booker gets back if they cancel their own place: 'none' (the
     *  default), 'until_7_days' or 'until_30_days' before the start
     *  (lib/event-refund.ts). Staff can refund anyone at any time. */
    refundPolicy: text("refund_policy").notNull().default("none"),
    /** Captioned external links shown under the description (motion forms, etc.). */
    links: jsonb("links").$type<EventLink[]>().notNull().default([]),
    /** Downloadable files (public); metadata only — bytes live in object storage. */
    attachments: jsonb("attachments").$type<EventAttachment[]>().notNull().default([]),
    /** The event's one promotional picture, from the site file library. Shown at
     *  the top of the event page, and used as its social-card image. */
    imageId: uuid("image_id").references(() => siteFiles.id, { onDelete: "set null" }),
    /** Who is speaking, in the order the page lists them. See EventSpeaker. */
    speakers: jsonb("speakers").$type<EventSpeaker[]>().notNull().default([]),
    // Headline member/standard prices kept for listings; the full structured set
    // (incl. student/concession) lives in event_ticket_types.
    memberPricePennies: integer("member_price_pennies"),
    publicPricePennies: integer("public_price_pennies"),
    /** CPD hours this event is worth (null = not a CPD event). Pre-fills the
     *  certificate send; the organiser can override per send. */
    cpdHours: real("cpd_hours"),
    /** Which CPD activity type (1–8, A1–4 / B5–8) this event credits toward the
     *  annual renewal. Null = not CPD-applicable (the default). See docs/events-cpd.md. */
    cpdActivityType: integer("cpd_activity_type"),
    published: boolean("published").notNull().default(false),
    /** The call for proposals' questions (docs/conference-proposals.md). Null
     *  until somebody adds one. The form knows nothing about the event. */
    proposalsFormId: uuid("proposals_form_id").references(() => forms.id, { onDelete: "set null" }),
    /** The last day the call takes proposals, as a London calendar day
     *  ("2027-03-01"). Null = the call is not open: setting the day is what
     *  opens it (lib/conference-proposals.ts, `callState`). */
    proposalsCloseOn: date("proposals_close_on"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Site search: title, then venue or platform, then description. Generated. */
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce("title", '')), 'A') ||
  setweight(to_tsvector('english', coalesce("location", '')), 'B') ||
  setweight(to_tsvector('english', coalesce("description", '')), 'C')`,
    ),
  },
  (t) => [uniqueIndex("events_slug_unique").on(t.slug), index("events_zoom_meeting_idx").on(t.zoomMeetingId), index("events_search_tsv_idx").using("gin", t.searchTsv)],
);

/** Talk, workshop or poster — the fixed core's session kind
 *  (lib/conference-proposals.ts holds the labels). */
export const proposalSessionKind = pgEnum("proposal_session_kind", ["talk", "workshop", "poster"]);

/** What the reviewers decided. Null on the proposal is "not decided". */
export const proposalDecision = pgEnum("proposal_decision", ["accepted", "declined"]);

/**
 * A SESSION SOMEBODY HAS PROPOSED for an event (docs/conference-proposals.md).
 * The fixed core is columns here, because Harbour acts on it; the
 * organisers' questions are a general form submission this row points at.
 *
 * WHO: a member's record, or a guest's name and email, never both — the check
 * constraint holds it. A member is never asked for what their record already
 * says, so a member's proposal carries no name or email of its own.
 *
 * 🛑 ERASURE: `form_answers` holds no member id, so an erase deletes the
 * SUBMISSION (services/member-erase.ts), and this row goes with it by cascade.
 */
export const eventProposals = pgTable(
  "event_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "cascade" }),
    guestName: text("guest_name"),
    guestEmail: text("guest_email"),
    /** The member who gave up this address. Set by members_preserve_guest_proposals
     *  for erasure and export only. Never evidence of authorship. */
    guestRecordId: uuid("guest_record_id").references(() => members.id, { onDelete: "cascade" }),
    /** The historical address match is ambiguous. Only staff can resolve it. */
    guestReviewRequired: boolean("guest_review_required").notNull().default(false),
    /** Someone took the address after submission. Only an explicit reviewer link counts. */
    guestManualOnly: boolean("guest_manual_only").notNull().default(false),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    sessionKind: proposalSessionKind("session_kind").notNull(),
    /** Accepted or declined; null until somebody decides. A decision can be
     *  changed, and each change emails the proposer (services/event-proposals.ts). */
    decision: proposalDecision("decision"),
    /** The reviewer's note, which goes into the proposer's email as written. */
    decisionNote: text("decision_note"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: uuid("decided_by").references(() => members.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("event_proposals_submission_unique").on(t.submissionId),
    index("event_proposals_event_idx").on(t.eventId, t.createdAt),
    index("event_proposals_member_idx").on(t.memberId),
    index("event_proposals_guest_record_idx").on(t.guestRecordId),
    check(
      "event_proposals_who",
      sql`(${t.memberId} is not null and ${t.guestName} is null and ${t.guestEmail} is null) or (${t.memberId} is null and ${t.guestName} is not null and ${t.guestEmail} is not null)`,
    ),
  ],
);

/**
 * The single-use link a guest proposal's receipt carries when the address typed
 * belongs to a member. Following it while signed in as
 * THAT member links the proposal to their record; nothing else does. Only the
 * token's SHA-256 is stored (`id`), as with `password_reset_tokens`.
 */
export const eventProposalClaims = pgTable(
  "event_proposal_claims",
  {
    id: text("id").primaryKey(),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => eventProposals.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_proposal_claims_proposal_idx").on(t.proposalId), index("event_proposal_claims_member_idx").on(t.memberId)],
);

/**
 * One email a conference sends about its own call for proposals.
 *
 * 🛑 `journal_issue_calls` WITH THE ISSUE SWAPPED FOR THE EVENT. The anchor is
 * `events.proposals_close_on`; an offset before it, a derived send time, a sent
 * stamp and a recipient count mean exactly what they mean there, and the row
 * IS a scheduled campaign (`campaignId`) for the same reason.
 *
 * One difference, on purpose: no audience columns. The call always goes to
 * members who get Events emails, and the organiser sees how many, never who
 * (services/conference-calls.ts).
 */
export const eventProposalCalls = pgTable(
  "event_proposal_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** WHICH EMAIL: a template id from src/lib/conference-calls.ts. */
    kind: text("kind").notNull().default("call"),
    /** Days before the call closes: how `sendAt` was arrived at. History once
     *  `dateSetByHand` is true. */
    offsetDays: integer("offset_days").notNull(),
    sendAt: timestamp("send_at", { withTimezone: true }).notNull(),
    /** The organiser named the day, so a later change to the closing day leaves
     *  it where it is. */
    dateSetByHand: boolean("date_set_by_hand").notNull().default(false),
    campaignId: uuid("campaign_id").references(() => emailCampaigns.id, { onDelete: "set null" }),
    /** Whose name it goes out in; their write access to THIS event is asked
     *  again when it fires. */
    scheduledBy: uuid("scheduled_by").references(() => members.id, { onDelete: "set null" }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    recipientCount: integer("recipient_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("event_proposal_calls_event_idx").on(t.eventId),
    index("event_proposal_calls_due_idx").on(t.sendAt).where(sql`${t.sentAt} is null`),
  ],
);

/**
 * People on an event's programme — see `eventPersonRole` above. A row with a
 * `name` is a guest speaker (services/event-people.ts).
 */
export const eventPeople = pgTable(
  "event_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** Not nullable: a guest with no person is a free-text speaker, and those
     *  live in `events.speakers`. */
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    role: eventPersonRole("role").notNull().default("speaker"),
    position: integer("position").notNull().default(0),
    /** A guest speaker's name as the event bills it ("Dr Ada Nkemelu"). Null on
     *  a member picked from People, who is billed by their record. */
    name: text("name"),
    /** The paragraph about a guest speaker. */
    bio: text("bio"),
    /** A guest speaker's headshot, from the one file library. */
    imageId: uuid("image_id").references(() => siteFiles.id, { onDelete: "set null" }),
    /** The name a linked member is billed under on this event. Null: their
     *  record's name. (Their paragraph is the person's: `members.speaker_bio`.) */
    shownName: text("shown_name"),
    /** What this speaker or host told us through their dietary link, for this
     *  event only (lib/dietary.ts). Null: not asked, or nothing to tell. */
    dietaryRequirements: text("dietary_requirements"),
    /** On the event's Hosts list (services/event-organisers.ts). A host who
     *  also speaks keeps role 'speaker' (or their guest billing); a host who
     *  does not speak has role 'host'. */
    isHost: boolean("is_host").notNull().default(false),
    /** The Hosts list's own order. */
    hostPosition: integer("host_position").notNull().default(0),
    /** Whether this person attended, for their CPD certificate (services/cpd-certificates.ts).
     *  Null: undecided, so attended by default once the event has passed.
     *  False: the organiser left them out. */
    attended: boolean("attended"),
  },
  (t) => [uniqueIndex("event_people_event_member_unique").on(t.eventId, t.memberId), index("event_people_member_idx").on(t.memberId)],
);

/**
 * Everyone who organises an event, in order. An enquiry from the event page
 * reaches all of them. Its own table rather than a role on `event_people`,
 * which several readers take with no role filter (#757).
 */
export const eventOrganisers = pgTable(
  "event_organisers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [uniqueIndex("event_organisers_event_member_unique").on(t.eventId, t.memberId), index("event_organisers_member_idx").on(t.memberId)],
);

/** Who can book a tier. Tiers are THE pricing model: an event's member-only
 *  status, headline prices and bookability all derive from its tiers. Both
 *  audiences see both prices (the ineligible one greyed — members see their
 *  discount; visitors see what membership would save). */
export const tierAudience = pgEnum("tier_audience", ["public", "members"]);

/**
 * Structured ticket tiers per event — clean, typed pricing (vs a free-text
 * field) so prices can be reused (reports, suppression, Checkout line items).
 */
export const eventTicketTypes = pgTable("event_ticket_types", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: uuid("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" }),
  label: text("label").notNull(), // "Standard", "Member", "Member (low-waged)"
  pricePennies: integer("price_pennies").notNull().default(0),
  audience: tierAudience("audience").notNull().default("public"),
  /** Optional note shown under the label, e.g. "Verified at checkout". */
  eligibility: text("eligibility"),
  /**
   * A restricted rate (student, unwaged, bursary): real, but not what the public
   * pays. Excluded from the headline public price so a £45 concession can't be
   * shown as the standard rate beside a £65 member one.
   */
  concession: boolean("concession").notNull().default(false),
  /**
   * On a members' type: only a member on a training tier
   * (`membership_tiers.asks_still_training`) may book it, checked against their
   * account (`hasCurrentStudentMembership`). A flag on a members' type, so the
   * previous app version read it as members only. The four audiences an
   * organiser chooses from are composed from this, `audience` and `concession`
   * in ONE place, lib/ticket-audience.ts.
   */
  studentMembersOnly: boolean("student_members_only").notNull().default(false),
  /**
   * "At most N places" on this type, drawn from `events.capacity`; null = no
   * limit beyond the event's total. Not a split: the limits need not add up to
   * the total, and a booking needs room in both (`bookEvent`). Never above the
   * total (`updateEvent`).
   */
  maxPlaces: integer("max_places"),
  /**
   * When this type stops being sold: a fixed last day, as a
   * London calendar day ("2026-10-01"), OR a number of weeks before the event,
   * which moves with the event's date. Never both; neither = on sale for as
   * long as the event takes bookings. The last day counts. Resolved in ONE
   * place, lib/event-sale-end.ts; refused in `bookEvent`.
   */
  saleEndsOn: date("sale_ends_on"),
  saleEndsWeeksBefore: integer("sale_ends_weeks_before"),
  position: integer("position").notNull().default(0),
}, (t) => [
  check(
    "event_ticket_types_sale_ends_one_way",
    sql`(${t.saleEndsOn} is null or ${t.saleEndsWeeksBefore} is null) and (${t.saleEndsWeeksBefore} is null or ${t.saleEndsWeeksBefore} > 0)`,
  ),
]);

export const eventTickets = pgTable("event_tickets", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: uuid("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" }),
  /** THE PERSON IN THIS PLACE: the booker (services/events.ts bookEvent takes
   *  one place per booking). An older booking of several places has each guest
   *  on their own record. Who BOOKED is the payment's person,
   *  `contributions.member_id` through `contributionId`. Null: nobody known,
   *  a guest nobody named, or one whose address only a deleted record holds. */
  memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  contributionId: uuid("contribution_id").references(() => contributions.id, {
    onDelete: "set null",
  }),
  /** The name and email given for this place when it was booked. */
  attendeeName: text("attendee_name"),
  attendeeEmail: text("attendee_email"),
  /** What this place cost, after a committee member's free place. An older
   *  booking of several places can hold them at two rates, so a place's share
   *  of the payment is this, not the payment divided evenly. Null on older
   *  places, which did not record it. */
  pricePennies: integer("price_pennies"),
  /** The type's LABEL as booked, written on every booking and never rewritten:
   *  what the ticket DISPLAYS (the attendee list, exports, the booking email).
   *  Not what it is counted by: that is `ticketTypeId`. */
  ticketType: text("ticket_type"),
  /** The ticket's type, by id, so a renamed type keeps its tickets. What every
   *  count and grouping by type reads, through the one rule in
   *  services/event-ticket-type.ts: this id, or for a NULL one the event's first
   *  type (by position) carrying the ticket's label.
   *
   *  🛑 ON DELETE SET NULL, never cascade or restrict: a removed type must
   *  neither take the seat with it nor be refused. Older tickets also hold
   *  NULL, which is why the label fallback exists. */
  ticketTypeId: uuid("ticket_type_id").references(() => eventTicketTypes.id, { onDelete: "set null" }),
  /** Access or communication needs given WHEN BOOKING, for THIS place (§85).
   *  A guest has no member record to hold theirs, and the person who needs the
   *  hearing loop is often not the person paying — so it belongs to the seat.
   *  Where the holder is a member with the field on their own record, the record
   *  wins: see `resolveAccessNeeds` in lib/access-needs.ts, which is the only
   *  place that decides. Read by the attendee list, never edited there. */
  accessNeeds: text("access_needs"),
  /** Dietary notes given WHEN BOOKING a catered event that asks, for
   *  THIS place and this event only (lib/dietary.ts). */
  dietaryRequirements: text("dietary_requirements"),
  /** When the booker confirmed they are eligible for a declared rate (a
   *  concession type, lib/ticket-audience.ts). Null on any other place, and on
   *  places booked before the declaration was asked. */
  eligibilityDeclaredAt: timestamp("eligibility_declared_at", { withTimezone: true }),
  /** Did the holder attend? Drives CPD certificates + renewal pre-fill. Defaults to
   *  true for all holders once the event passes (a stored, editable default). */
  attended: boolean("attended").notNull().default(false),
  /** When attendance was decided. NULL = never decided, so the default-on-pass may
   *  set it; non-NULL = an explicit decision (admin tick/untick), left untouched. */
  attendedAt: timestamp("attended_at", { withTimezone: true }),
  /** This booker's Zoom registration: the id that maps a participant-report row
   *  back to this ticket, and their UNIQUE single-device join link. Null when Zoom
   *  is dormant, the event isn't online, or the holder is the meeting host (who
   *  can't be registered — they get the shared link instead). */
  zoomRegistrantId: text("zoom_registrant_id"),
  zoomJoinUrl: text("zoom_join_url"),
  /** Minutes actually in the meeting. Informational: attendance itself is "did they
   *  join at all" (deliberately not policing duration for CPD). */
  zoomAttendedMinutes: integer("zoom_attended_minutes"),
  /** The booking was cancelled (by staff, or because the whole event was called
   *  off). Soft: the row and its contribution stay for the audit + refund trail,
   *  but every "who's coming" query excludes it and the seat is freed. */
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancellationReason: text("cancellation_reason"),
  /** Where the seat came from: the WordPress payments import's
   *  `wp:item:<line item id>:<place number>`, unique so a re-run never doubles
   *  a seat. Null on a seat Harbour made. */
  sourceRef: text("source_ref"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("event_tickets_member_idx").on(t.memberId),
  index("event_tickets_zoom_registrant_idx").on(t.zoomRegistrantId),
  index("event_tickets_ticket_type_idx").on(t.ticketTypeId),
  uniqueIndex("event_tickets_source_ref_idx").on(t.sourceRef).where(sql`${t.sourceRef} is not null`),
]);

// Automated reminders for an event. Two KINDS share this table + the pg-boss
// schedule:
//   - 'book'   — marketing: send the templated event-reminder to a chosen audience
//                (a saved view) a fixed number of days before, to encourage
//                bookings. Honours the "event-reminders" opt-out; skipped if full;
//                excludes people who've already booked.
//   - 'attend' — transactional: one reminder to the people who've BOOKED, a fixed
//                24h before ("see you there" + joining details). Ignores the
//                marketing opt-out (they booked); sends even when full; audience
//                columns are null (recipients = ticket-holders).
// sendAt = starts_at − offset_days, recomputed if the event date moves. sentAt =
// fired (idempotency); the pg-boss job carries the intended sendAt so a stale job
// (date changed / row deleted) recognises itself and no-ops.
export const eventReminders = pgTable(
  "event_reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** 'book' (audience-based, marketing) or 'attend' (booked attendees, transactional). */
    kind: text("kind").notNull().default("book"),
    /** Audience source — a saved view. Null for 'attend'. */
    audienceViewId: uuid("audience_view_id"),
    /** Human label for the audience, resolved at create time for display. */
    audienceLabel: text("audience_label").notNull().default(""),
    /** Days before the event start (one of lib/event-reminders REMINDER_OFFSETS). */
    offsetDays: integer("offset_days").notNull(),
    /** Computed send time (starts_at − offsetDays). Recomputed if the event moves. */
    sendAt: timestamp("send_at", { withTimezone: true }).notNull(),
    /** Set when the reminder has fired (or was skipped) — makes re-runs idempotent. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** How many recipients it went to (for the editor's "sent to N" display). */
    recipientCount: integer("recipient_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_reminders_event_idx").on(t.eventId)],
);

/**
 * What speakers and hosts have been emailed about an event (services/
 * event-speaker-emails.ts): one row per person per kind, written before the
 * email leaves and taken back when nothing went, so a save that touches the
 * programme, or a job that runs twice, never sends one twice.
 * `recipientKey` is the member id, or "guest:<address>" for a guest speaker.
 */
export const eventSpeakerEmails = pgTable(
  "event_speaker_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** 'briefing' | 'day-before'. */
    kind: text("kind").notNull(),
    recipientKey: text("recipient_key").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("event_speaker_emails_once_idx").on(t.eventId, t.kind, t.recipientKey)],
);

// One-off messages an organiser sends to an event's booked attendees (e.g. "Tube
// strike tomorrow — plan ahead"). Free text wrapped in the Society email template and
// sent to ticket-holders (transactional — ignores the marketing opt-out). One row
// per broadcast: the record of what attendees were told, surfaced on the event.
export const eventMessages = pgTable(
  "event_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    /** The member id of the staff sender (informational). */
    sentBy: uuid("sent_by").references(() => members.id, { onDelete: "set null" }),
    recipientCount: integer("recipient_count").notNull().default(0),
    /** Who it went to: 'attendees' (everyone booked) or 'speakers' (everyone
     *  named on the programme). The vocabulary is `lib/event-notes.ts`. */
    audience: text("audience").$type<EventNoteAudience>().notNull().default("attendees"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_messages_event_idx").on(t.eventId)],
);

/**
 * Who may watch a recording, set per recording by the organiser — a conference
 * keynote can be public while the rest of the day is members-only.
 *
 * Three levels: 'members', 'booked' (holders of a place on the event) and
 * 'public' (lib/recordings.ts).
 */
export const recordingVisibility = pgEnum("recording_visibility", ["members", "booked", "public"]);

/**
 * Recordings of an event. One-to-many, because a conference or a day event has
 * several sessions — a column on `events` could hold one link and no label.
 *
 * `events.recording_available` is the PRE-event promise ("this will be
 * recorded"). These rows are the post-event fact. The public page
 * shows the promise only while the event is still ahead, and afterwards shows
 * only recordings this viewer may actually watch — so the two can never
 * contradict each other on screen.
 *
 * Provider-agnostic on purpose: a URL, and no field that assumes YouTube, Zoom
 * or anything else.
 */
export const eventRecordings = pgTable(
  "event_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** What this recording is — "Keynote", "Afternoon panel". */
    label: text("label").notNull(),
    /** The link, wherever it is hosted. http(s); validated in the service. */
    url: text("url").notNull(),
    visibility: recordingVisibility("visibility").notNull().default("members"),
    /** Passcode or access instructions, ENCRYPTED at rest (services/secret-box.ts)
     *  and never returned to a viewer the visibility rule excludes. */
    accessNote: text("access_note"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_recordings_event_idx").on(t.eventId)],
);

/**
 * A bought recording: access to the event's "People who booked" recordings
 * without a place. Not an `event_tickets` row, so no attendance, CPD, reminder
 * or capacity ever sees it. The money is `contribution_id` (type event_ticket,
 * metadata.recording); the row goes with it if the payment is never made.
 */
export const eventRecordingTickets = pgTable(
  "event_recording_tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id, { onDelete: "cascade" }),
    pricePennies: integer("price_pennies").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("event_recording_tickets_event_idx").on(t.eventId),
    index("event_recording_tickets_member_idx").on(t.memberId),
    uniqueIndex("event_recording_tickets_contribution_idx").on(t.contributionId),
  ],
);

/**
 * Certificate numbers for CPD certificates of attendance — `<short name>/YYYY/NNNN`,
 * sequential within the year (design Rev B §17).
 *
 * The PDF is generated on demand and never stored; the NUMBER is stored, because
 * a number that changed on every download could not be quoted in an enquiry,
 * which is the only job §17 gives it. Keyed by (event, member) so an admin
 * preview and the member's own download are the same certificate with the same
 * number.
 */
export const cpdCertificateNumbers = pgTable(
  "cpd_certificate_numbers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** Stored, not derived from issuedAt, so the printed year and the year the
     *  sequence counted in cannot drift apart. */
    year: integer("year").notNull(),
    /** The NNNN within the year, from 1. Padding is a rendering concern. */
    seq: integer("seq").notNull(),
    /** The rendered string, denormalised so the office can search for exactly
     *  what the member reads off the page. */
    number: text("number").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One number per person per event, forever — this is what makes it stable.
    uniqueIndex("cpd_cert_numbers_event_member_idx").on(t.eventId, t.memberId),
    // Backstop for concurrent allocation, which `certificateNumberFor` serialises
    // on an advisory lock: two requests at the same seq cannot both land.
    uniqueIndex("cpd_cert_numbers_year_seq_idx").on(t.year, t.seq),
    uniqueIndex("cpd_cert_numbers_number_idx").on(t.number),
  ],
);

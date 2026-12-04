import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { and, asc, eq, inArray, isNotNull, isNull, like, ne, notInArray, notLike, sql } from "drizzle-orm";

import { db } from "./client.js";
import fixture from "./fixtures/members.json";
import { countryFor, nationFor, postcodeFor, regionFor } from "./fixture-residence.js";
import { seedEnvironmentRefusal } from "./seed-guard.js";
import { seedNewsSection, seedWebsiteNav } from "./seed-website-nav.js";
import { seedWpNews } from "./seed-wp-news.js";
import { seedGeocodeCache } from "./seed-geocode-cache.js";
import { seedJournal } from "./seed-journal.js";
import { ensureJournalFolder, importSiteDocuments, importSiteImages, indexNewsletterArchive } from "./seed-site-media.js";
import { ensureFolder, uploadFile } from "../services/site-media.js";
import { memberWorkLocations, appSettings, authCredentials, committeeAppointments, committeePositions, contributions, giftAidDeclarations, emailCampaigns, emailCampaignTemplates, emailRecipients, equalityPrompts, equalityResponses, eventOrganisers, eventPeople, eventRecordings, eventTickets, eventTicketTypes, events, memberCommunications, memberRoles, members, membershipPeriods, membershipTiers, memberships, memberWebsiteChecks, savedViews } from "./schema/index.js";
import { equalityStampsFor } from "../services/equality-monitoring.js";
import { EQUALITY_QUESTIONS, equalityCycle } from "../lib/equality-monitoring.js";
import { hashPassword } from "../services/auth.js";
import { listedInDirectory } from "../services/directory.js";
import { websiteList } from "../lib/membertext.js";
import { encryptExtensionSecret } from "../services/secret-box.js";
import { reconcileMembershipPeriods } from "../services/membership-history.js";
import { liveMembership } from "../services/membership-check.js";
import { type MemberRole } from "../services/members.js";
import { type EmailBlock } from "../services/email-templates.js";
import { type SavedViewFilter } from "./schema/saved-views.js";
import { DEFAULT_SETTINGS } from "../services/settings.js";
import { LANGUAGES } from "../lib/member-options.js";
import { ACCESS_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, CONCESSION_OPTIONS } from "../lib/directory-fields.js";
import { londonLocalToUtc } from "../lib/format.js";
import type { DonationFund } from "../lib/donations.js";
import { withoutTitle } from "../lib/member-name.js";
import { UK_CANONICAL } from "../lib/countries.js";
import { seedConferenceCall, seedProposalReview } from "./seed-conference-call.js";
import { seedRenewalDemo } from "./seed-renewals.js";
import { siteFilePath } from "../services/site-files.js";
import { NEWSLETTER, moduleOn } from "../lib/modules.js";
import { BURSARY_NAME, JOURNAL_TITLE, ORG_DOMAIN, ORG_NAME, ORG_SHORT_NAME, mailbox } from "../lib/org.js";
import { DEV_OWNER, DEV_OWNER_LIKE } from "./dev-owner.js";

// Dev seed: the four tiers + the synthetic ~700-member fixture (no PII) loaded
// into members + a membership each. Run with `bun run db:seed` (after migrate).
// Best run against a fresh DB — `docker compose down -v && up`, then migrate.

// 🛑 NO JOB RUNNER IN A SEED. The seed goes through the services, and a service
// may queue a job: setting the conference's closing day queues its call email
// (`seedConferenceCall`). Starting pg-boss for that would start its workers
// too, which send whatever a dirty dev database has due, from a seed. Off, an
// enqueue is skipped with one warning and the daily nets send on the day.
process.env.HARBOUR_JOBS ??= "off";

type FixtureStatus = "Active" | "RenewingSoon" | "NotRenewed" | "Cancelled" | "Pending";
type Fixture = {
  first: string;
  last: string;
  email: string;
  tier: "UK" | "INTL" | "STU";
  status: FixtureStatus;
  renewal: "Auto" | "Manual";
  renews: string;
  joined: string;
  accreditation: string;
  sees: string[];
  location: string;
  postcode: string;
  lat: number;
  lng: number;
};
const FIXTURE = fixture as unknown as Fixture[];

// Every scenario login and staff account sits on the organisation's own domain
// (`mailbox()`), so a pattern on that domain picks them all out.
const ORG_LOGIN_LIKE = `%@${ORG_DOMAIN}`;

/**
 * Fixture members whose name is saved with a title, as saving "Dr Xavier
 * Abbott" writes it: `full_name` carries the title, the pair does not. Every
 * other fixture member's `full_name` is null, so without these no seeded page
 * would show a title, and a page that drops one would look right locally.
 */
const TITLED: Record<string, string> = {
  "xavier.abbott@example.org": "Dr",
  "sheryl.stroman@example.org": "Prof.",
  "janessa.donnelly@example.org": "Dr",
};

/**
 * The bulk fixture member who is also the dev "member" login: the first ACTIVE
 * fixture member by email. Read off the fixture, never off the database, so a
 * fresh seed and a re-seed pick the same person whatever else has been
 * inserted by then (the contacts seeded further down sort ahead of every
 * fixture member).
 */
const DEV_MEMBER_EMAIL: string = FIXTURE.filter((f) => f.status === "Active").map((f) => f.email).sort()[0] ?? "";

// Fixture status → stored membership status. "RenewingSoon" stores as active
// (the admin derives the display label from the near renewal date).
const STORED_STATUS: Record<FixtureStatus, "active" | "lapsed" | "cancelled" | "pending"> = {
  Active: "active",
  RenewingSoon: "active",
  NotRenewed: "lapsed",
  Cancelled: "cancelled",
  Pending: "pending",
};

// The four tiers, with the three facts the public Membership page reads: where
// each sits (`sortOrder`), whether the page offers it a card
// (`featuredOnMembershipPage`) and the line it says about itself (`blurb`).
// The blurbs are the same words the migration puts on prod. Life is granted,
// never sold, so it has no card and needs no line, and it sorts last, so a page
// about rates does not lead on the tier that is not one.
const tiers = [
  {
    slug: "uk-member",
    name: "UK member",
    pricePennies: 5000,
    billingInterval: "year",
    sortOrder: 1,
    featuredOnMembershipPage: true,
    // 🛑 ONE SEEDED PRICE ID, ON THIS TIER ONLY, AND NEVER A REAL ONE. Harbour
    // creates a tier's Price itself on save (services/stripe-catalogue.ts, #491)
    // and nothing else may write the column — so the payments e2e project, whose
    // server holds a key that must never reach Stripe, has no way to arrange a
    // priced tier except the seed. UK carries one so "a priced tier is offered";
    // International deliberately carries none so "an unpriced one is not" can be
    // asserted beside it. Dormant servers ignore it (no key, no Checkout), and a
    // real key treats an id Stripe has never heard of as absent and replaces it.
    stripePriceId: "price_e2e_never_called",
    blurb:
      `For members based in the United Kingdom. Your event discount applies to every ${ORG_SHORT_NAME} event, in person and online.`,
  },
  {
    slug: "intl-member",
    name: "International member",
    pricePennies: 6000,
    billingInterval: "year",
    sortOrder: 2,
    featuredOnMembershipPage: true,
    blurb: "For members based outside the United Kingdom. Your event discount applies to our online events.",
  },
  {
    slug: "student",
    name: "Student member",
    pricePennies: 3500,
    billingInterval: "year",
    sortOrder: 3,
    featuredOnMembershipPage: true,
    // 🛑 ONLY WHAT DIFFERS FROM THE SHARED LIST. Online journal access, the
    // newsletter and the event discount are already in "Every
    // membership includes" directly above the card; repeating them here would
    // bury this tier's real distinction, the bursary.
    blurb: `For students of psychotherapy or related disciplines. Eligible for the ${BURSARY_NAME} Fund.`,
    // 🛑 NO FREE FIRST YEAR HERE. Nothing has been decided: a student pays £35 a
    // year as a discounted rate. The offer is a tick-box on People → Membership
    // tiers, unticked, for the Society to switch on if it chooses. Prod's tiers
    // carry no `introductory_free_months` either.
    //
    // The tests that need the offer turn it ON themselves at the start of the
    // run and off in a `finally` — tests/e2e/free-first-year.spec.ts.
    //
    // (The price stays £35 whether the offer is on or off: pricing a tier at
    // zero for a year is the `tierNeverExpires` trap — a tier that bills nothing
    // is permanently exempt from lapsing and from auto-archive.)
    //
    // The tier that asks "are you still in training?" at renewal: a column, not
    // the slug `student` typed into the code. The migration backfills it onto
    // prod, and this is the same fact for a database built from scratch.
    asksStillTraining: true,
    // 🛑 THE ONE TIER THAT CARRIES NO FIND A THERAPIST LISTING. Students are not
    // yet qualified, so they may not list themselves until they are. Every other
    // tier takes the column's `true` default, so this is the only row that says
    // it.
    //
    // Backfilled onto prod by migration 20260905T140200, unlike the free year
    // above, because this is a rule about who may practise publicly rather than
    // an offer the Society may or may not want to run. A student's opt-in is
    // untouched, so ticking the tier back on restores their listing.
    directoryListingIncluded: false,
  },
  { slug: "life", name: "Life member", pricePennies: 0, billingInterval: null, sortOrder: 4, featuredOnMembershipPage: false, blurb: null },
];

const TIER_SLUG: Record<Fixture["tier"], string> = { UK: "uk-member", INTL: "intl-member", STU: "student" };

// Demo events, placed RELATIVE TO THE SEED RUN rather than on fixed dates.
// Fixed dates drift into the past: a past event renders no booking panel, and
// an Events list left with one upcoming event has a Category facet with one
// option, which correctly hides itself (`FacetGroup` returns null at
// `live.length <= 1`) and takes its own spec with it.
//
// Three past webinars, then a webinar, the conference and the reading group
// ahead, the conference far enough out to be worth booking. `londonAt` builds
// the instant from a London wall-clock time, so DST is handled wherever in the
// year the run lands and "18:30" stays 18:30 on screen.
const londonAt = (daysFromNow: number, hhmm: string): Date => {
  const day = new Date(Date.now() + daysFromNow * 86_400_000);
  // en-CA is YYYY-MM-DD, and the timeZone makes it London's calendar day.
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(day);
  return londonLocalToUtc(`${ymd}T${hhmm}`);
};

/**
 * The same offset, a week earlier at a time while it lands on Christmas Eve,
 * Christmas Day, Boxing Day or New Year's Day, which no Society event is held on:
 * the conference is seeded a fixed number of days out, so a seed run on the
 * wrong day would put it on Christmas Day. A week, so it keeps its day of the
 * week.
 */
const awayFromHolidays = (daysFromNow: number): number => {
  const holiday = (d: number) => ["12-24", "12-25", "12-26", "01-01"].includes(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + d * 86_400_000)).slice(5));
  let d = daysFromNow;
  while (holiday(d)) d -= 7;
  return d;
};

// The conference is named for the year it falls in, which 88 days on from an
// autumn seed can be the next one.
const CONFERENCE_DAY = awayFromHolidays(88);
const conferenceYear = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric" }).format(londonAt(CONFERENCE_DAY, "09:30"));

const EVENTS = [
  {
    slug: "postmodern-playfulness",
    title: "Postmodern Playfulness: philosophical reflection and therapy",
    category: "webinar",
    startsAt: londonAt(49, "10:00"),
    endsAt: londonAt(49, "12:00"),
    location: "Online · Zoom",
    capacity: 80,
    memberOnly: false,
    memberPricePennies: 1200,
    publicPricePennies: 1800,
    published: true,
    // The description says "two hours of CPD", so the record has to as well —
    // and without it the certificate action on the attendee list has no hours to
    // put on the document (§17, §84).
    cpdHours: 2,
    cpdActivityType: 2,
    description:
      "A live webinar with Dr Hester Quillfeather on re-enchanting practice. The session takes up postmodern reflexivity as a playful mode, focused on what happens in the consulting room when the therapist relaxes the demand for fixed meaning.\n\nLive attendance is recommended; those who cannot make it live receive a recording within 72 hours, viewable for 30 days. Counts as two hours of CPD.",
  },
  {
    slug: "annual-conference-2026",
    title: `${ORG_SHORT_NAME} Annual Conference ${conferenceYear}`,
    category: "conference",
    startsAt: londonAt(CONFERENCE_DAY, "09:30"),
    endsAt: londonAt(CONFERENCE_DAY, "17:00"),
    location: "Regent’s University, London",
    capacity: 150,
    memberOnly: false,
    memberPricePennies: 6500,
    publicPricePennies: 9500,
    published: true,
    // The conference invites a donation, so the seeded database exercises the
    // donation + Gift Aid panel. Without this the control never renders and the
    // e2e for it passes vacuously in CI while failing to test anything.
    donationsEnabled: true,
    description:
      "The Society’s flagship event: a full day of keynotes, papers and workshops on existential and phenomenological practice. Keynote speakers and the call for papers are announced here first.\n\nLunch and refreshments are included. A limited number of bursary places are available for students and unwaged members.",
  },
  {
    slug: "reading-group-heidegger",
    title: "Reading group: Heidegger, Being and Time §§ 25–27",
    category: "reading_group",
    startsAt: londonAt(114, "19:00"),
    endsAt: londonAt(114, "20:30"),
    location: "Online · Zoom",
    capacity: null,
    memberOnly: false,
    memberPricePennies: 0,
    publicPricePennies: 800,
    published: true,
    description:
      "Our monthly close-reading group continues with the sections on das Man and everyday being-with. Newcomers welcome; the text is read slowly and no prior Heidegger is assumed.\n\nFree to members. The reading and joining link are circulated the week before.",
  },
  {
    slug: "wonder-dread-attunement",
    title: "Wonder, dread, attunement",
    category: "webinar",
    startsAt: londonAt(-14, "18:30"),
    endsAt: londonAt(-14, "20:00"),
    location: "Online · Zoom",
    capacity: 80,
    memberOnly: false,
    memberPricePennies: 1200,
    publicPricePennies: 1800,
    published: true,
    // A PAST CPD event, so the attendee list's past state has certificates it can
    // actually issue.
    cpdHours: 1.5,
    cpdActivityType: 2,
    description: "Fourth in Dr Hester Quillfeather’s webinar series on re-enchanting practice. Recording available to members.",
  },
  {
    slug: "heidegger-in-the-consulting-room",
    title: "Heidegger in the consulting room",
    category: "webinar",
    startsAt: londonAt(-63, "18:30"),
    endsAt: londonAt(-63, "20:00"),
    location: "Online · Zoom",
    capacity: 80,
    memberOnly: false,
    memberPricePennies: 1200,
    publicPricePennies: 1800,
    published: true,
    description: "Third in Dr Hester Quillfeather’s webinar series on re-enchanting practice. Recording available to members.",
  },
  {
    slug: "on-the-philosophical-mood",
    title: "On the philosophical mood",
    category: "webinar",
    startsAt: londonAt(-97, "18:30"),
    endsAt: londonAt(-97, "20:00"),
    location: "Online · Zoom",
    capacity: 80,
    memberOnly: false,
    memberPricePennies: 1200,
    publicPricePennies: 1800,
    published: true,
    description: "Second in Dr Hester Quillfeather’s webinar series on re-enchanting practice. Recording available to members.",
  },
];

// Per-event format/recording + structured ticket tiers (keyed by slug). The
// member/standard prices on the event itself are the listing headline; these
// are the full set shown on the booking page + admin editor.
// `audience` and `concession` are set wherever they matter: left to their
// column defaults, every tier is an unrestricted PUBLIC one, so no event would
// have a member price (deriveFromTiers returns null for the member half) and
// none would have a concession to exclude.
type Ticket = { label: string; pricePennies: number; eligibility?: string; audience?: "public" | "members"; concession?: boolean };
const WEBINAR_TICKETS: Ticket[] = [
  { label: "Member", pricePennies: 1200, eligibility: "Members only", audience: "members" },
  { label: "Standard", pricePennies: 1800, eligibility: "Open to all" },
  { label: "Student / concession", pricePennies: 900, eligibility: "For students and trainees", concession: true },
];
const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// A seed has no session; the media service still wants an actor for the audit.
const seedActor = { role: "superadmin" as const };

/** Holds no staff role: a member or contact, never a staff login. */
const holdsNoStaffRole = () => notInArray(members.id, db.select({ id: memberRoles.memberId }).from(memberRoles));

/**
 * 🛑 A TICKET'S MONEY NAMES ITS EVENT AND HOLDS A PLACE, as `bookEvent` writes
 * them: the payment carries `{ eventId, ticket }` and the seat points back at
 * the payment. Without both, Payments lists tickets the Events report cannot
 * count. So this runs after the events and their ticket types, and each price
 * is the ticket type's own.
 *
 * One PARTIAL refund among them, deliberately: a full refund makes the naive
 * "sum of succeeded" and the money rule agree, so it is the one shape that
 * shows the rule working on a screen. A single place is partly refunded from
 * the Stripe Dashboard, which leaves the row `succeeded` carrying what went
 * back (`record_refund`), and so does this.
 *
 * Guarded on any ticket payment existing, as the payments before it are.
 */
async function seedTicketPayments(): Promise<number> {
  const [existing] = await db.select({ id: contributions.id }).from(contributions).where(eq(contributions.type, "event_ticket")).limit(1);
  if (existing) return 0;
  // Synthetic members who hold a membership, as the bookings take them; the
  // login fixtures are one state each and stay out of it.
  const payers = await db
    .selectDistinct({ id: members.id, first: members.firstName, last: members.lastName, email: members.email })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .where(and(holdsNoStaffRole(), notLike(members.email, ORG_LOGIN_LIKE)))
    .orderBy(asc(members.email))
    .limit(8);
  const TICKETS: { event: string; ticket: string; date: string; payerIdx?: number; guest?: { first: string; last: string; email: string }; pending?: true; refund?: number }[] = [
    // £18 taken, £6 back: the partial.
    { event: "on-the-philosophical-mood", ticket: "Standard", date: "2026-06-18", payerIdx: 1, refund: 600 },
    { event: "on-the-philosophical-mood", ticket: "Member", date: "2026-05-20", payerIdx: 4 },
    { event: "heidegger-in-the-consulting-room", ticket: "Standard", date: "2026-02-11", guest: { first: "Joseph", last: "Okonkwo", email: "joseph.okonkwo@example.org" } },
    { event: "heidegger-in-the-consulting-room", ticket: "Member", date: "2025-10-08", payerIdx: 6, pending: true },
  ];
  let written = 0;
  for (const t of TICKETS) {
    const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.slug, t.event)).limit(1);
    if (!ev) continue;
    const [type] = await db
      .select({ id: eventTicketTypes.id, pricePennies: eventTicketTypes.pricePennies })
      .from(eventTicketTypes)
      .where(and(eq(eventTicketTypes.eventId, ev.id), eq(eventTicketTypes.label, t.ticket)))
      .orderBy(asc(eventTicketTypes.position))
      .limit(1);
    if (!type) continue;
    // A signed-out booker is a CONTACT, which is what `bookEvent` makes of one.
    let person = t.payerIdx != null ? payers[t.payerIdx] : undefined;
    if (t.guest) {
      const g = t.guest;
      const cols = { id: members.id, first: members.firstName, last: members.lastName, email: members.email };
      const [found] = await db.select(cols).from(members).where(eq(members.email, g.email)).limit(1);
      person = found ?? (await db.insert(members).values({ email: g.email, firstName: g.first, lastName: g.last, marketingOptIn: false, filingState: "contact" }).returning(cols))[0];
    }
    if (!person) continue;
    const at = new Date(`${t.date}T12:00:00Z`);
    const [paid] = await db
      .insert(contributions)
      .values({
        memberId: person.id,
        type: "event_ticket",
        amountPennies: type.pricePennies,
        status: t.pending ? "pending" : "succeeded",
        refundAmountPennies: t.refund ?? null,
        metadata: { eventId: ev.id, ticket: t.ticket },
        createdAt: at,
      })
      .returning({ id: contributions.id });
    await db.insert(eventTickets).values({
      eventId: ev.id,
      memberId: person.id,
      contributionId: paid!.id,
      attendeeName: `${person.first} ${person.last}`.trim(),
      attendeeEmail: person.email,
      ticketType: t.ticket,
      ticketTypeId: type.id,
      pricePennies: type.pricePennies,
      createdAt: at,
    });
    written += 1;
  }
  return written;
}

/**
 * PICTURES ON THE DEMO EVENTS — a promotional image and a speaker's headshot,
 * the two things the Society's real events actually carry.
 *
 * Here rather than in `SITE_IMAGES`, deliberately: that list is the Society's
 * own published pictures and a migrate script puts every one of it onto PROD.
 * These are demo furniture, so they belong with the demo events. The bytes are
 * photographs already in `public/` for the site's own use.
 *
 * The ids are pinned for the same reason `SITE_IMAGES`'s are — the events below
 * refer to a picture by uuid, and a re-seed that minted fresh ones would leave
 * an event pointing at nothing.
 */
const EVENT_PICTURES = [
  {
    id: "3f2d1a7e-9c40-4f61-8a25-6bd0e17c4a92",
    source: "photos/reading_room.jpg",
    title: "Reading group",
    alt: "A quiet reading room lined with bookshelves, chairs drawn into a circle",
  },
  {
    id: "8c6b5e13-2af7-4d09-b3e8-51d7c9a06f44",
    source: "photos/portrait.jpg",
    title: "Ada Nkemelu",
    alt: "Ada Nkemelu, head and shoulders, in a white collared shirt",
  },
] as const;

/** Which demo event gets which picture, and who is speaking at it. Each guest
 *  speaker has an email: the conference is upcoming, and every guest on an
 *  upcoming event must have one (lib/event-speakers.ts). */
const EVENT_PICTURE_USE: Record<string, { imageId?: string; speakers?: { name: string; bio: string; imageId: string | null; email: string }[] }> = {
  "reading-group-heidegger": { imageId: EVENT_PICTURES[0].id },
  "annual-conference-2026": {
    speakers: [
      {
        name: "Dr Ada Nkemelu",
        bio: "Ada Nkemelu is an existential psychotherapist and supervisor in private practice in Manchester, and a visiting lecturer at Regent’s University London.\n\nHer keynote asks what phenomenology offers a therapist who is tired: the ordinary exhaustion of the work, rather than the crisis version of it.",
        imageId: EVENT_PICTURES[1].id,
        email: "ada.nkemelu@example.org",
      },
      {
        name: "Tomás Iriarte",
        // No headshot on purpose: the page has to draw a speaker without one.
        bio: "Tomás Iriarte trained in Buenos Aires and London and writes on Daseinsanalysis. He works with adults in private practice, and his paper looks at boredom as a way into the question of time in the consulting room.",
        imageId: null,
        email: "tomas.iriarte@example.org",
      },
    ],
  },
};

/**
 * TWO MEMBERS LINKED TO THE CONFERENCE, beside the two guest speakers it
 * already has — so a freshly seeded database shows both halves of the same
 * block at once, which is the whole point of the split. One speaks and one
 * hosts, because a page with only speakers on it never draws the role.
 *
 * Picked through `listedInDirectory`, the directory's own predicate, so the
 * names really do link to a profile that exists. A database where fewer than
 * two members are listed simply gets no links rather than a broken one.
 */
async function seedEventPeople(): Promise<void> {
  const [conf] = await db.select({ id: events.id }).from(events).where(eq(events.slug, "annual-conference-2026")).limit(1);
  if (!conf) return;
  // THE CONFERENCE IS CONNIE'S, so the seeded Conference organiser's one
  // conference has an organiser. Only where nobody is set, so an organiser
  // chosen by hand survives a re-seed. The staff logins are seeded before the
  // events, so she exists. Written straight to the list rather than through
  // services/events.ts, which the seed does not import.
  const [connie] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("conference-organiser"))).limit(1);
  const confHasHost = (await db.select({ id: eventPeople.id }).from(eventPeople).where(and(eq(eventPeople.eventId, conf.id), eq(eventPeople.isHost, true))).limit(1)).length > 0;
  if (connie && !confHasHost) {
    // The Hosts list is the event's people marked is_host; the legacy table is
    // written alongside (migration 20261118T222800).
    await db.insert(eventPeople).values({ eventId: conf.id, memberId: connie.id, role: "host", position: 100, isHost: true, hostPosition: 0 }).onConflictDoUpdate({ target: [eventPeople.eventId, eventPeople.memberId], set: { isHost: true, hostPosition: 0 } });
    await db.insert(eventOrganisers).values({ eventId: conf.id, memberId: connie.id, position: 0 }).onConflictDoNothing();
  }
  const picked = await db
    .select({ id: members.id })
    .from(members)
    .where(listedInDirectory())
    .orderBy(asc(members.lastName), asc(members.firstName))
    .limit(2);
  if (picked.length < 2) return;
  await db
    .insert(eventPeople)
    .values([
      { eventId: conf.id, memberId: picked[0]!.id, role: "speaker" as const, position: 0 },
      // A host who also speaks: one row, both roles.
      { eventId: conf.id, memberId: picked[1]!.id, role: "speaker" as const, position: 1, isHost: true, hostPosition: 1 },
    ])
    .onConflictDoNothing();
  await db.insert(eventOrganisers).values({ eventId: conf.id, memberId: picked[1]!.id, position: 1 }).onConflictDoNothing();

  // AND ONE EVENT WITH AN ORGANISER, so the event record's Organiser field and
  // the member record's "· organised" history row can be seen on a fresh
  // database (#707). 🛑 A PAST event, on purpose: the upcoming ones keep an
  // empty Organiser field, and a past event sends no reminders.
  const [heidegger] = await db.select({ id: events.id }).from(events).where(eq(events.slug, "heidegger-in-the-consulting-room")).limit(1);
  if (heidegger) {
    await db.insert(eventPeople).values({ eventId: heidegger.id, memberId: picked[1]!.id, role: "host", position: 0, isHost: true, hostPosition: 0 }).onConflictDoNothing();
    await db.insert(eventOrganisers).values({ eventId: heidegger.id, memberId: picked[1]!.id, position: 0 }).onConflictDoNothing();
  }
}

/** A small plain JPEG whose colour comes from the id, so each placeholder
 *  differs (the library refuses the same bytes twice). */
async function placeholderJpeg(id: string): Promise<Uint8Array> {
  const { Jimp } = await import("jimp");
  const color = (Number.parseInt(id.slice(0, 6), 16) * 256 + 0xff) >>> 0;
  return new Uint8Array(await new Jimp({ width: 64, height: 64, color }).getBuffer("image/jpeg"));
}

/** Put the demo pictures in the library and hang them on their events. */
async function seedEventPictures(): Promise<void> {
  const folder = await ensureFolder(seedActor, "Events");
  for (const pic of EVENT_PICTURES) {
    try {
      await uploadFile(seedActor, {
        id: pic.id,
        // The pictures are the site overlay's; an install without them gets a
        // placeholder, one per id (the library refuses the same bytes twice).
        bytes: existsSync(siteFilePath(pic.source, appRoot)) ? new Uint8Array(readFileSync(siteFilePath(pic.source, appRoot))) : await placeholderJpeg(pic.id),
        mime: "image/jpeg",
        filename: pic.source.split("/").pop()!,
        title: pic.title,
        alt: pic.alt,
        folderId: folder.id,
      });
    } catch (e) {
      // Already in the library on a re-seed — the same bytes under the same id.
      if (!(e as Error).message.includes("already in the library")) throw e;
    }
  }
  for (const [slug, use] of Object.entries(EVENT_PICTURE_USE)) {
    // Each guest speaker is a person, as an event's save makes them
    // (`saveGuestSpeakers`, services/events.ts, which the seed does not
    // import): the contact with their address, made where there is none, and a
    // row on the event's people list with their billing. Only a guest with no
    // person stays in `speakers`.
    const guests = [];
    const free = [];
    for (const s of use.speakers ?? []) {
      const parts = withoutTitle(s.name).split(" ");
      await db
        .insert(members)
        .values({ email: s.email, fullName: s.name, firstName: parts[0]!, lastName: parts.slice(1).join(" "), marketingOptIn: false, filingState: "contact" })
        .onConflictDoNothing({ target: members.email });
      const [person] = await db.select({ id: members.id }).from(members).where(and(eq(members.email, s.email), isNull(members.deletedAt))).limit(1);
      if (person) guests.push({ ...s, personId: person.id });
      else free.push(s);
    }
    const [ev] = await db
      .update(events)
      .set({ ...(use.imageId ? { imageId: use.imageId } : {}), ...(use.speakers ? { speakers: free } : {}) })
      .where(eq(events.slug, slug))
      .returning({ id: events.id });
    if (ev && guests.length > 0)
      await db
        .insert(eventPeople)
        .values(guests.map((g, i) => ({ eventId: ev.id, memberId: g.personId, role: "speaker" as const, position: i, name: g.name, bio: g.bio, imageId: g.imageId })))
        .onConflictDoNothing();
  }
}

const EVENT_EXTRAS: Record<string, { format: string; recordingAvailable: boolean; tickets: Ticket[] }> = {
  "postmodern-playfulness": { format: "online", recordingAvailable: true, tickets: WEBINAR_TICKETS },
  "annual-conference-2026": {
    format: "in_person",
    recordingAvailable: false,
    tickets: [
      { label: "Member", pricePennies: 6500, eligibility: "Members only", audience: "members" },
      { label: "Standard", pricePennies: 9500, eligibility: "Open to all" },
      // A concession cheaper than the member rate, and not a price the public can
      // simply choose. See migration 0130.
      { label: "Student / unwaged", pricePennies: 4500, eligibility: "Bursary places available", concession: true },
    ],
  },
  "reading-group-heidegger": {
    format: "online",
    recordingAvailable: false,
    tickets: [
      { label: "Member", pricePennies: 0, eligibility: "Included with membership", audience: "members" },
      { label: "Standard", pricePennies: 800, eligibility: "Open to all" },
    ],
  },
  "wonder-dread-attunement": { format: "online", recordingAvailable: true, tickets: WEBINAR_TICKETS },
  "heidegger-in-the-consulting-room": { format: "online", recordingAvailable: true, tickets: WEBINAR_TICKETS },
  "on-the-philosophical-mood": { format: "online", recordingAvailable: true, tickets: WEBINAR_TICKETS },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parseDate = (s: string): Date => {
  const [d, mon, y] = s.split(" ");
  return new Date(Date.UTC(Number(y), Math.max(0, MONTHS.indexOf(mon ?? "")), Number(d)));
};

// The fixture's renewal dates, and the literal periods below, are as they stood
// on this day. A later run moves each forward by the whole days since, so a
// renewal keeps its distance from the run date and the dev `member` login
// (DEV_MEMBER_EMAIL) never renews in the past.
const SEED_DATES_AS_OF = Date.UTC(2026, 9, 19);
const SEED_SHIFT_MS = Math.max(0, Math.floor((Date.now() - SEED_DATES_AS_OF) / 86_400_000)) * 86_400_000;
const seedDate = (s: string): Date => new Date(parseDate(s).getTime() + SEED_SHIFT_MS);

// Directory enrichment: a deduped name slug + a languages mix, so the public
// directory's profile links and the Languages facet (> FACET_LIMIT) work off the
// bare seed (the rich prod data has these; the fixtures don't).
const EXTRA_LANGS = LANGUAGES.slice(1); // everything except English, cycled across members

/** Street names for the fixture register's postal addresses — see the `address`
 *  field below. Ordinary British street words, cycled with the member's index so
 *  a re-seed is stable, in the shape of address the WordPress import delivers. */
const STREETS = [
  "Bedford Row",
  "Fitzjohn's Avenue",
  "Harley Street",
  "Gower Street",
  "Belsize Park Gardens",
  "Wimpole Street",
  "Devonshire Place",
  "Rosslyn Hill",
  "Church Road",
  "Victoria Road",
  "Mill Lane",
  "Queen's Park Terrace",
];
// Country of residence, and whether there is a UK postcode to publish, both come
// from `fixture-residence.ts` — derived from the fixture's own town, which is the
// only thing in the fixture that says where a member actually is. (Membership
// type UK/Intl is the billing TIER, and is not where anybody lives.)
// The three "you work with" axes for the SYNTHETIC fixtures — a realistic spread
// (not a blanket assumption; real prod data is mapped data-only, no fabricated
// In person/Psychotherapy — see migrations 0080/0081). Varied by index so each
// facet has coverage to demo + test.
const axesFor = (f: Fixture, i: number): { settings: string[]; clientTypes: string[]; workTypes: string[] } => {
  const clientTypes = f.sees
    .filter((s) => ["Individuals", "Couples", "Groups"].includes(s))
    .map((s) => (s === "Couples" ? "Couples & relationships" : s));
  if (i % 6 === 0 && !clientTypes.includes("Families")) clientTypes.push("Families");
  return {
    settings: [...(i % 10 < 7 ? ["In person"] : []), ...(f.sees.includes("Online") || i % 3 === 0 ? ["Online"] : [])],
    clientTypes,
    workTypes: [
      ...(i % 8 < 6 ? ["Psychotherapy & counselling"] : []),
      ...(f.sees.includes("Supervision") || i % 5 === 0 ? ["Supervision"] : []),
      ...(i % 9 === 0 ? ["Training & CPD"] : []),
      ...(i % 11 === 0 ? ["Coaching"] : []),
    ],
  };
};
/**
 * FEES, CONCESSIONS AND AREAS OF EXPERIENCE for the synthetic fixtures (design
 * notice §78).
 *
 * 🛑 THE SEED HAS TO EXERCISE EVERY FACET. A facet with one option correctly
 * hides itself (FacetGroup renders nothing below two live options), and takes
 * the spec that checks it down with it — so a thin seed turns a real regression
 * into a green run. Every option below therefore lands on several members, and
 * a good share of members get NOTHING, because the empty-summary rule on the
 * listing card is only exercised by a listing that holds neither a fee nor a
 * concession.
 *
 * Deliberately not everyone: most members will never fill these in, and a seed
 * where every member has a fee would hide how the page reads for them.
 */
/** A fee in the member's own country's currency: pounds in the UK, kronor in
 *  Sweden (at roughly ten to the pound, written the Swedish way), euros in the
 *  rest of the fixture's countries, which all use the euro. */
const feeIn = (country: string, amount: number): string =>
  country === UK_CANONICAL ? `£${amount}` : country === "Sweden" ? `${amount * 10} kr` : `€${amount}`;

const feesFor = (i: number, country: string): { feePerSession: string; concessionaryRate: string; concessions: string[]; feesNote: string } => {
  // Roughly half say nothing at all about money — the empty-slot case.
  if (i % 2 === 1) return { feePerSession: "", concessionaryRate: "", concessions: [], feesNote: "" };
  // A single amount, or a range: "£60", "£60–£90". The same spread in every
  // country; only the currency follows the member.
  const FEES: readonly (readonly [number] | readonly [number, number])[] = [[60], [70], [75], [80], [90], [60, 90], [65, 85], [70]];
  const [from, to] = FEES[(i / 2) % FEES.length]!;
  return {
    // A kronor range puts the unit once, at the end: "650–850 kr".
    feePerSession:
      to === undefined ? feeIn(country, from) : country === "Sweden" ? `${from * 10}–${feeIn(country, to)}` : `${feeIn(country, from)}–${feeIn(country, to)}`,
    // A concessionary rate WITHOUT any tick, on some, so "Offers concessions"
    // is exercised on its own rather than only alongside the four options.
    concessionaryRate: i % 6 === 0 ? `from ${feeIn(country, 45)}` : "",
    concessions: CONCESSION_OPTIONS.filter((_, n) => (i / 2 + n) % 4 === 0 || (n === 0 && i % 8 === 0)),
    feesNote: i % 10 === 0 ? "Two low-cost places are usually open; ask when you get in touch." : "",
  };
};

/** Areas of experience: every option on enough members to be a live facet, and
 *  plenty of members with none — most therapists will not fill this in. */
const areasFor = (i: number): string[] =>
  i % 3 === 0 ? AREAS_OF_EXPERIENCE_OPTIONS.filter((_, n) => (i / 3 + n) % 4 === 0 || (i + n) % 7 === 0) : [];

/** The two training lists beside existential: realistic bundles a therapist
 *  might hold, handed out by index so a re-seed is stable. Most members hold
 *  neither, so both groups are live facets in dev without every card full. */
const ALSO_TRAINED_BUNDLES: string[][] = [
  ["Integrative"],
  ["Person-centred", "Psychodynamic"],
  ["Gestalt"],
  ["Psychoanalytic", "Group analysis"],
  ["Jungian"],
  ["Cognitive behavioural therapy (CBT)", "Integrative"],
  ["Systemic and family therapy"],
  ["Humanistic", "Transpersonal"],
];
const SPECIALIST_BUNDLES: string[][] = [
  ["Eye movement desensitisation and reprocessing (EMDR)"],
  ["Internal Family Systems (IFS)"],
  ["Mindfulness-based therapy"],
  ["Eye movement desensitisation and reprocessing (EMDR)", "Compassion-focused therapy (CFT)"],
  ["Dialectical behaviour therapy (DBT)"],
  ["Psychosexual and relationship therapy"],
  ["Acceptance and commitment therapy (ACT)"],
  ["Hypnotherapy"],
];
const alsoTrainedFor = (i: number): string[] => (i % 3 === 1 ? ALSO_TRAINED_BUNDLES[Math.floor(i / 3) % ALSO_TRAINED_BUNDLES.length]! : []);
const specialistTrainingsFor = (i: number): string[] => (i % 5 === 2 ? SPECIALIST_BUNDLES[Math.floor(i / 5) % SPECIALIST_BUNDLES.length]! : []);

/**
 * A practice website for most listed members, and none for the rest.
 *
 * 🛑 WITHOUT THEM A WHOLE COLUMN IS INVISIBLE IN DEV: the listing field is
 * empty and the monthly link-check (services/website-check.ts) has nothing to
 * check — a feature that correctly renders nothing on an empty fixture and
 * takes its own review down with it.
 *
 * NOT everybody, deliberately. "This member has no website" is a state the
 * listing renders and the profile-completeness meter counts, so a fixture
 * where every single person has one would hide the other half of every one of
 * those.
 *
 * Every seventh gets a SECOND address, because the field holds up to three
 * (MAX_WEBSITES) and one-per-member would never exercise the multi-line split
 * — nor the check lines that appear one per address.
 *
 * `.example.org` throughout: RFC 2606 reserves it, so nothing here can point a
 * dev environment (or a curious reader) at somebody's real site.
 */
const websiteFor = (slug: string, i: number): string | null => {
  if (i % 3 === 2) return null; // roughly a third list no website
  // 🛑 THE SLUG IS PASSED IN, NOT RECOMPUTED. `memberSlug` is STATEFUL — it
  // keeps a seen-count so a second Jane Doe becomes "jane-doe-2" — so calling
  // it twice for one person hands the second caller the -2 form and shifts the
  // numbering for everybody after. The host and the profile URL must be the
  // same name, and only one call can produce it.
  const host = `${slug}.example.org`;
  const first = `https://${host}`;
  return i % 7 === 0 ? `${first}\nhttps://${host}/practice` : first;
};

/**
 * Access to the member's OWN address — the answers a therapist who sees people
 * at home gives.
 *
 * 🛑 IT DELIBERATELY COVERS THE HOME-ONLY MEMBERS. The work-location rows below
 * are made for every fifth in-person member, so the other four in five see
 * people in person and have no practice address. A seed that gave them nothing
 * would leave the Access facet's home half untested. Members who are not in
 * person get none: the question has a precondition and the seed keeps it.
 *
 * 🛑 AND IT IS A SMALL MINORITY, because that is what is true: most
 * therapists will never fill this in, which is what the work-location seed
 * already says of itself ("some addresses carry NONE"). The rail's Access group
 * sits under Setting's "In person" and counts in-person members only.
 */
const homeAccessFor = (f: Fixture, i: number): string[] => {
  if (!axesFor(f, i).settings.includes("In person")) return [];
  if (i % 5 === 0) {
    // Has a practice address, which carries its own answers. A slim slice of
    // them ALSO answer for home, because a member with two addresses and two
    // DIFFERENT answers is the case the union has to get right and the profile
    // has to keep apart — and a seed with no such member tests neither.
    return i % 15 === 0 ? ACCESS_OPTIONS.filter((_, n) => (i + n) % 5 === 0) : [];
  }
  // Home-only, and only one in four of them: the rest have said nothing, which
  // is a real state the profile renders as nothing.
  if (i % 4 !== 0) return [];
  return ACCESS_OPTIONS.filter((_, n) => (i + n) % 3 === 0);
};

// ── "Donors who aren't members" — the saved view and its letter ─────────────

const DONOR_VIEW_NAME = "Donors who aren't members";

/**
 * Gave money in the years the seed's donations fall in, and is not an Active
 * member. Status is the People list's display status, which already counts a
 * cancelled membership paid through to a future date as Active, so every other
 * status is "not a member today".
 */
const DONOR_VIEW_FILTER: SavedViewFilter = {
  donated: ["2025", "2026"],
  statuses: ["Former member", "Pending", "Event attendee", "Non-member"],
};

const DONOR_TEMPLATE_NAME = "Thank you, and an invitation to join";
const DONOR_TEMPLATE_SUBJECT = "Thank you, and an invitation";

/**
 * 🛑 THE THANK-YOU COMES FIRST AND DOES NOT DEPEND ON THE ASK. A letter that
 * opens with gratitude and turns immediately into a sales pitch reads as a
 * pretext, and the audience includes people who will never be members —
 * organisations, funders, a former member who has retired. So the gift is
 * thanked on its own terms, the invitation is offered second and plainly, and
 * nothing in it implies the giving was insufficient.
 *
 * A starting point, not a finished send: the office edits it in the composer
 * every time, which is what a saved template is for.
 */
const DONOR_TEMPLATE_BLOCKS: EmailBlock[] = [
  // 🛑 NO HEADING BLOCK. The campaign frame already prints the subject at the
  // top, so a heading would repeat it in a second type size.
  {
    type: "text",
    text: `You have given to the ${ORG_NAME}, and we are grateful. Gifts to the Society keep the journal and the annual conference within reach of people at the start of their careers, and support its bursary work for trainees who could not otherwise afford their courses.`,
  },
  {
    type: "text",
    text: "We are writing because you are not a member, and it seemed worth saying that you would be welcome. Membership brings the journal, every issue of it since 1990, members' rates on events, a listing in Find a therapist if you see clients, and a vote at the AGM.",
  },
  { type: "button", label: "See what membership includes", url: `https://${ORG_DOMAIN}/join` },
  {
    type: "text",
    text: "And if membership is not for you, nothing changes. Your support is welcome either way, and we will keep you posted on what it pays for.",
  },
];

const slugSeen = new Map<string, number>();
function memberSlug(first: string, last: string): string {
  const base = `${first} ${last}`.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const n = (slugSeen.get(base) ?? 0) + 1;
  slugSeen.set(base, n);
  return n === 1 ? base : `${base}-${n}`;
}

/**
 * Refuse to seed anything that looks like real data.
 *
 * The member insert below UPSERTS, so a run against production would overwrite
 * live member profiles with fixture bios, locations and postcodes. Independent
 * checks, because each alone is defeatable: a tunnel makes prod look local, a
 * deployment can be renamed, and an empty dev database has no emails to
 * inspect.
 *
 * The environment half lives in `seed-guard.ts` — see the long note there for
 * why a docker service name is not a local host. It is a separate file because
 * this one seeds on import, so nothing may `import` it to ask a question.
 *
 * 🛑 SEED_ALLOW_REMOTE=1 OVERRIDES THE ENVIRONMENT HALF AND NOTHING ELSE. It is
 * the one flag for "yes, I know this database is not on my laptop", which the
 * documented on-box seed in docs/deploy.md carries, and it does not switch off
 * the check that looks at whether real members are already in there. Those are
 * two different permissions: seeding an empty beta is routine, and upserting
 * fixture bios over live profiles is the accident the whole guard exists for.
 */
async function refuseIfThisLooksLikeProduction(): Promise<void> {
  if (process.env.SEED_ALLOW_REMOTE === "1") {
    console.warn("SEED_ALLOW_REMOTE=1 — seeding a database that is not local. The real-data check below still applies.");
  } else {
    const refusal = seedEnvironmentRefusal(process.env);
    if (refusal) throw new Error(refusal);
  }
  // Last check, and it has no override: does the data already there look real?
  // Fixture members all use
  // example.org / the Society's own domains.
  // No members table means an empty database, which is exactly what this is for,
  // so a missing table is a pass rather than an error.
  const [row] = await (async () => {
    try {
      return (await db.execute(sql`select count(*)::int as total, count(*) filter (where email not like '%@example.org' and email not like ${ORG_LOGIN_LIKE} and email not like ${DEV_OWNER_LIKE})::int as real_looking from members`)) as unknown as { total: number; real_looking: number }[];
    } catch {
      return [];
    }
  })();
  if (row && row.total > 20 && row.real_looking > row.total * 0.2) {
    throw new Error(
      `Refusing to seed: ${row.real_looking} of ${row.total} members have addresses that are not fixture addresses, so this looks like real data. There is no flag for this one — empty the members table first if you are certain.`,
    );
  }
}

/**
 * A cycle of membership survey answers, so the report can be SEEN working.
 *
 * 🛑 A FILTERING REPORT DEMONSTRATES AS EMPTY ON A THIN DATABASE: with no
 * answers, "Equality monitoring" opens on four zeroes and no report of it can
 * be reviewed. The point of the filters is crossing a protected characteristic
 * with a region or a membership type, and that needs hundreds of rows spread
 * across both.
 *
 * 🛑 IT GOES THROUGH `equalityStampsFor`, THE REAL STAMPING CODE. A seed that
 * invented its own country and tier values would demonstrate the report against
 * data no submission could produce, and the first real cycle would look nothing
 * like it.
 *
 * 🛑 AND IT WRITES `equality_prompts` FOR BULK FIXTURES ONLY, never for a named
 * scenario account. The wizard specs need their logins un-asked this cycle (the
 * survey is drawn only while `shouldAskEquality` is true), and
 * `tests/e2e/_wizard-record.ts` restores that by deleting a login's prompts,
 * which is the seeded state only while this writes none for `renew-auto@`,
 * `life@`, `qualified@` or `freeyear-ending@`. Those are
 * on the organisation's own domain; everything touched here is `@example.org`,
 * minus the one bulk fixture that is a login.
 *
 * Deterministic from the member's own index, so two runs seed the same figures
 * and a screenshot taken today matches one taken tomorrow.
 */
async function seedMembershipSurvey(): Promise<{ responses: number; skipped: number }> {
  const cycle = equalityCycle();
  const existing = await db.select({ id: equalityResponses.id }).from(equalityResponses).where(eq(equalityResponses.cycle, cycle)).limit(1);
  // 🛑 NOT AN UPSERT AND IT CANNOT BE. The answers carry no member id, so there
  // is no key to conflict on — a second run would simply double the cycle.
  if (existing.length > 0) return { responses: 0, skipped: 0 };

  // The bulk fixture only, and not the one bulk member that is also the dev
  // member LOGIN (DEV_MEMBER_EMAIL, the constant the login is picked by).
  // Everything a spec signs in as is either that row or an
  // scenario account on the organisation's own domain.
  const pool = await db
    .select({ id: members.id })
    .from(members)
    .where(and(like(members.email, "%@example.org"), ne(members.email, DEV_MEMBER_EMAIL)))
    .orderBy(asc(members.email));
  if (pool.length === 0) return { responses: 0, skipped: 0 };

  // ── The two free-text fields the stamps band ────────────────────────────────
  // Seeded here, or every stamp would read "Not recorded" and the facet would
  // hide itself for having one option.
  // `pronouns_public` stays false, which is its default and the member's choice.
  const pronounFor = ["she/her", "he/him", "she/her", "they/them", "", "she/her", "he/him", "", "she/her", "he/they"];
  for (const [n, value] of pronounFor.map((v, i) => [i, v] as const)) {
    if (!value) continue;
    const ids = pool.filter((_, i) => i % pronounFor.length === n).map((m) => m.id);
    if (ids.length > 0) await db.update(members).set({ pronouns: value }).where(and(inArray(members.id, ids), isNull(members.pronouns)));
  }

  // 🛑 ACCESS NEEDS ONLY ON MEMBERS WHO HOLD NO EVENT TICKET. A member-level
  // access need WINS over the copy stored on a booking (see migration
  // 20260824T163237), so giving one to a seeded attendee rewrites what the
  // attendee list shows and takes admin-event-attendees.spec.ts with it.
  const ticketed = await db.select({ id: eventTickets.memberId }).from(eventTickets).where(isNotNull(eventTickets.memberId));
  const ticketedIds = new Set(ticketed.map((t) => t.id).filter((id): id is string => id != null));
  const accessNeedsText = ["Step-free access, please.", "Please use a hearing loop.", "Large print handouts.", "Captions on recordings."];
  const accessPool = pool.filter((m, i) => !ticketedIds.has(m.id) && i % 8 === 3);
  for (const [n, value] of accessNeedsText.map((v, i) => [i, v] as const)) {
    const ids = accessPool.filter((_, i) => i % accessNeedsText.length === n).map((m) => m.id);
    if (ids.length > 0) await db.update(members).set({ accessNeeds: value }).where(and(inArray(members.id, ids), isNull(members.accessNeeds)));
  }

  // ── Who answered ───────────────────────────────────────────────────────────
  // Roughly two in three answer and one in twelve is asked and passes, which is
  // about what a diversity return gets. Both by index, so it is the same set
  // every run.
  const responders = pool.filter((_, i) => i % 3 !== 2);
  const skippers = pool.filter((_, i) => i % 12 === 5 && i % 3 === 2);

  const stamps = await equalityStampsFor(responders.map((m) => m.id));

  // A deterministic stream per member — an index alone would file every twelfth
  // member under the same answer to every question, which reads as a pattern in
  // the report rather than as a population.
  const pick = (seed: number, options: readonly { value: string }[], weights: number[]): string | null => {
    const r = ((Math.sin(seed) + 1) / 2) % 1;
    const total = weights.reduce((a, b) => a + b, 0);
    let acc = 0;
    for (let i = 0; i < options.length; i += 1) {
      acc += (weights[i] ?? 0) / total;
      if (r < acc) return options[i]?.value ?? null;
    }
    return null;
  };
  // Age, gender, gender-matches-birth-sex, ethnicity, disability, religion,
  // occupation — weighted to look like a UK psychotherapy membership rather than
  // a uniform draw, because a flat distribution suppresses nothing and the
  // report's own suppression would never be visible in review.
  const WEIGHTS: Record<string, number[]> = {
    ageBand: [2, 9, 20, 26, 22, 12, 5, 4],
    gender: [62, 26, 4, 2, 6],
    genderMatchesBirthSex: [88, 4, 8],
    ethnicGroup: [6, 5, 5, 74, 4, 6],
    disability: [14, 78, 8],
    religion: [40, 6, 28, 2, 4, 3, 1, 8, 8],
    earnerOccupation: [30, 16, 22, 24, 3, 5],
  };

  const values = responders.map((m, i) => {
    const row: Record<string, string | null> = {};
    for (const [q, question] of EQUALITY_QUESTIONS.entries()) {
      // One question in eleven is passed over — NULL, which the report counts as
      // "not answered" and never as an answer.
      row[question.key] = (i + q) % 11 === 0 ? null : pick(i * 7.13 + q * 3.7, question.options, WEIGHTS[question.key] ?? question.options.map(() => 1));
    }
    return {
      cycle,
      submittedMonth: `${new Date().getUTCFullYear()}-${String(((i % 6) + 1)).padStart(2, "0")}-01`,
      ...row,
      ...(stamps.get(m.id) ?? {}),
    };
  });

  for (let i = 0; i < values.length; i += 200) await db.insert(equalityResponses).values(values.slice(i, i + 200));

  const promptRows = [
    ...responders.map((m) => ({ memberId: m.id, cycle, state: "responded" })),
    ...skippers.map((m) => ({ memberId: m.id, cycle, state: "skipped" })),
  ];
  for (let i = 0; i < promptRows.length; i += 200) {
    await db
      .insert(equalityPrompts)
      .values(promptRows.slice(i, i + 200))
      .onConflictDoNothing({ target: [equalityPrompts.memberId, equalityPrompts.cycle] });
  }

  return { responses: values.length, skipped: skippers.length };
}

/**
 * Registered with and Member of (lib/member-options.ts). Every member's single
 * `accreditation` carried across as the migration carries it, then, by
 * fixture position, the shapes Find a Therapist's two groups need: some UKCP
 * members also on BACP (so ticking both narrows), BACP numbers, HCPC, BPC and
 * a typed licence among the "Other"s, and a few memberships.
 */
async function seedRegisters(): Promise<void> {
  await db.execute(sql`UPDATE members SET registered_with = CASE
      WHEN upper(accreditation) LIKE '%UKCP%' THEN '[{"body":"UKCP"}]'::jsonb
      WHEN upper(accreditation) LIKE '%BACP%' THEN '[{"body":"BACP"}]'::jsonb
      ELSE '[{"body":"another","name":""}]'::jsonb END
    WHERE nullif(trim(accreditation), '') IS NOT NULL AND registered_with = '[]'::jsonb`);
  await db.transaction(async (tx) => {
    for (const [i, f] of FIXTURE.entries()) {
      const reg: { body: string; number?: string; name?: string }[] =
        f.accreditation === "UKCP"
          ? [{ body: "UKCP" }, ...(i % 10 === 3 ? [{ body: "BACP" }] : [])]
          : f.accreditation === "BACP"
            ? [{ body: "BACP", ...(i % 5 === 0 ? { number: String(100000 + i) } : {}) }]
            : i % 3 === 0
              ? [{ body: "HCPC" }]
              : i % 3 === 1
                ? [{ body: "BPC" }]
                : [{ body: "another", name: "Licensed Professional Counselor (Texas)" }];
      const of = [
        ...(i % 9 === 0 ? [{ body: "BPS" }] : []),
        ...(i % 20 === 7 ? [{ body: "FETE" }] : []),
        ...(i % 14 === 0 ? [{ body: "PINK" }] : []),
      ];
      await tx.update(members).set({ registeredWith: reg, memberOf: of }).where(eq(members.email, f.email));
    }
  });
  // A save keeps UKCP ticked for a member the Society registers
  // (`registersColumns`), so the seed stores it as a save would.
  await db.execute(sql`UPDATE members SET registered_with = '[{"body":"UKCP"}]'::jsonb || registered_with
    WHERE ukcp_registered AND NOT registered_with @> '[{"body":"UKCP"}]'::jsonb`);
}

// The installation's own content for a database built from the baseline (its
// pages, menus and committee posts), when its overlay holds a seed.
const SITE_SEED = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "site", "sea", "seed.ts");

async function main(): Promise<void> {
  await refuseIfThisLooksLikeProduction();
  if (existsSync(SITE_SEED)) await ((await import(SITE_SEED)) as { default: () => Promise<void> }).default();
  await db.insert(membershipTiers).values(tiers).onConflictDoNothing({ target: membershipTiers.slug });
  const tierRows = await db.select({ id: membershipTiers.id, slug: membershipTiers.slug }).from(membershipTiers);
  const tierIdBySlug = new Map(tierRows.map((t) => [t.slug, t.id]));

  // App config (single row), if not present. The membership survey is ON in a
  // seeded database, unlike a fresh install: the wizard specs and the review
  // shoots walk through it. Settings turns it off.
  const hasSettings = await db.select({ id: appSettings.id }).from(appSettings).limit(1);
  if (hasSettings.length === 0) await db.insert(appSettings).values({ ...DEFAULT_SETTINGS, equalitySurveyEnabled: true });

  const inserted = await db
    .insert(members)
    .values(
      FIXTURE.map((f, i) => {
      // Once per member: memberSlug counts what it has seen, so a second call
      // for the same person is a different answer. See websiteFor.
      const slug = memberSlug(f.first, f.last);
      return {
        email: f.email,
        fullName: TITLED[f.email] ? `${TITLED[f.email]} ${f.first} ${f.last}` : null,
        firstName: f.first,
        lastName: f.last,
        slug,
        bio: `${f.first} ${f.last} is an existential psychotherapist working in ${f.location}.`,
        languages: i % 4 === 0 ? "English" : `English, ${EXTRA_LANGS[i % EXTRA_LANGS.length]}`,
        accreditation: f.accreditation,
        ...axesFor(f, i),
        ...feesFor(i, countryFor(f)),
        areasOfExperience: areasFor(i),
        alsoTrainedIn: alsoTrainedFor(i),
        specialistTrainings: specialistTrainingsFor(i),
        homeAccessFeatures: homeAccessFor(f, i),
        // 🛑 EVERY SEEDED MEMBER HAS A STREET LINE. The details step requires an
        // address, so without one no fixture could finish the wizard and
        // `clearRequiredAction` could not let a single one of them go.
        //
        // It is not an invented column: `billing_address_1` maps to
        // `members.address` (docs/wp-member-data-sources.md), and
        // `scripts/migrate/backfill-address-from-wp.ts` exists to fill it, so the
        // register that arrives at cut-over has these.
        // Deterministic from the index, so a re-seed is stable and two runs
        // photograph the same address.
        address: `${(i % 180) + 1} ${STREETS[i % STREETS.length]}`,
        town: f.location,
        country: countryFor(f),
        postcode: postcodeFor(f),
        latitude: f.lat,
        longitude: f.lng,
        // Where the fixture's real coordinates PLACE them, as a geocode would
        // have recorded beside them (fixture-residence.ts). Without these a
        // freshly seeded register would file all 700 under "No postcode".
        placedCountry: countryFor(f),
        placedNation: nationFor(f),
        placedRegion: regionFor(f),
        website: websiteFor(slug, i),
        directoryOptIn: true,
      };
      }),
    )
    // UPSERT, not do-nothing, so that re-seeding restores the state this file
    // describes:
    //
    // 1. `returning` only yields rows it actually inserted. With do-nothing, a
    //    database that already has members gets an EMPTY memberIdByEmail, and
    //    memberships, contributions, CPD entries and event tickets below all
    //    silently seed nothing.
    // 2. A row an older seed created would never gain a field added later (a
    //    slug, the languages, the country's spelling), leaving data that exists
    //    only locally for specs to chase.
    //
    // Only fixture-derived profile columns are overwritten.
    .onConflictDoUpdate({
      target: members.email,
      set: {
        fullName: sql`excluded.full_name`,
        firstName: sql`excluded.first_name`,
        lastName: sql`excluded.last_name`,
        slug: sql`excluded.slug`,
        bio: sql`excluded.bio`,
        languages: sql`excluded.languages`,
        accreditation: sql`excluded.accreditation`,
        settings: sql`excluded.settings`,
        clientTypes: sql`excluded.client_types`,
        workTypes: sql`excluded.work_types`,
        feePerSession: sql`excluded.fee_per_session`,
        concessionaryRate: sql`excluded.concessionary_rate`,
        concessions: sql`excluded.concessions`,
        feesNote: sql`excluded.fees_note`,
        areasOfExperience: sql`excluded.areas_of_experience`,
        alsoTrainedIn: sql`excluded.also_trained_in`,
        specialistTrainings: sql`excluded.specialist_trainings`,
        homeAccessFeatures: sql`excluded.home_access_features`,
        address: sql`excluded.address`,
        town: sql`excluded.town`,
        country: sql`excluded.country`,
        postcode: sql`excluded.postcode`,
        latitude: sql`excluded.latitude`,
        longitude: sql`excluded.longitude`,
        placedCountry: sql`excluded.placed_country`,
        placedNation: sql`excluded.placed_nation`,
        placedRegion: sql`excluded.placed_region`,
        website: sql`excluded.website`,
        directoryOptIn: sql`excluded.directory_opt_in`,
      },
    })
    .returning({ id: members.id, email: members.email });
  const memberIdByEmail = new Map(inserted.map((m) => [m.email, m.id]));

  // ── PRACTICE LOCATIONS AND THEIR ACCESS (design notice §78) ────────────────
  // Without member_work_locations the Access facet has nothing to count and the
  // profile's "Access to the practice" section never renders: a facet with
  // nothing behind it hides itself, and takes its own spec with it.
  //
  // Every one of the eight features lands on several members, and some
  // addresses carry NONE, because "this address has said nothing" is a state
  // the listing has to render (as nothing) and a test has to be able to see.
  //
  // Placed at the member's own coordinates rather than invented ones: the point
  // of the row is the access answers, and a fabricated postcode elsewhere in the
  // country would put a pin in the sea.
  const workLocationRows = FIXTURE.flatMap((f, i) => {
    const memberId = memberIdByEmail.get(f.email);
    // Only members who see people in person, which is the question's precondition.
    if (!memberId || !axesFor(f, i).settings.includes("In person") || i % 5 !== 0) return [];
    return [
      {
        memberId,
        label: `${f.location} practice`,
        town: f.location,
        // UK-only, exactly as on the member's own address — see postcodeFor.
        // `member_work_locations.postcode` is nullable (migration 0112) for this
        // reason: "an address needs a postcode OR a town", and a practice in
        // Amsterdam has a town.
        postcode: postcodeFor(f),
        latitude: f.lat,
        longitude: f.lng,
        // A rotating slice per member, plus a fixed extra so the rarer features
        // (hearing loop, assistance dogs) clear a count of one. Every fifth
        // address gets nothing at all.
        accessFeatures:
          i % 25 === 0 ? [] : ACCESS_OPTIONS.filter((_, n) => (i / 5 + n) % 3 === 0 || (i + n) % 8 === 0),
        sortOrder: 0,
      },
    ];
  });
  // Idempotent by hand: this table has no natural key to upsert on, so a re-seed
  // clears what the seed itself made rather than stacking a second copy on every
  // run. Only the fixture members' rows are touched.
  const seededMemberIds = workLocationRows.map((r) => r.memberId);
  if (seededMemberIds.length > 0) {
    await db.delete(memberWorkLocations).where(inArray(memberWorkLocations.memberId, seededMemberIds));
    await db.insert(memberWorkLocations).values(workLocationRows);
  }

  // A handful of life members, because the seed has to exercise the facet: a
  // tier with nobody on it correctly hides its own option, and takes the spec
  // that checks the option down with it. Prod has a handful too, so five is the
  // right order of magnitude — enough to see, few enough to stay recognisable
  // as the exception a granted membership is.
  const LIFE_MEMBER_INDEXES = [3, 41, 97, 158, 233];
  const lifeEmails = new Set(LIFE_MEMBER_INDEXES.map((i) => FIXTURE[i]?.email).filter((e): e is string => e != null));

  const membershipValues = FIXTURE.flatMap((f) => {
    const memberId = memberIdByEmail.get(f.email);
    // A life membership is granted, not sold, so it overrides whatever tier the
    // fixture was born with — the same way a LIFE plan overrides the paid plan
    // beside it on the WordPress import (scripts/migrate/wp-map.ts).
    const tierId = tierIdBySlug.get(lifeEmails.has(f.email) ? "life" : TIER_SLUG[f.tier]);
    if (!memberId || !tierId) return [];
    const stored = STORED_STATUS[f.status];
    return [
      {
        memberId,
        tierId,
        status: stored,
        renewalType: (f.renewal === "Manual" ? "manual" : "auto") as "manual" | "auto",
        startedAt: f.joined ? parseDate(f.joined) : null,
        currentPeriodEnd: f.renews ? seedDate(f.renews) : null,
        // Cancellation is deliberate, so record when the period ended.
        cancelAt: stored === "cancelled" && f.renews ? seedDate(f.renews) : null,
      },
    ];
  });
  // Idempotent from here down.
  //
  // onConflictDoNothing is NOT enough for memberships. The unique index is partial
  // (one ACTIVE membership per member), so a lapsed or cancelled row has nothing
  // to conflict with and would insert again on every run. Skip any member who
  // already has one, whatever its status. A membership is state; the seed's job
  // is to give a fixture member their first one, not to reassert it.
  const alreadyHasMembership = new Set(
    (await db.select({ memberId: memberships.memberId }).from(memberships)).map((r) => r.memberId),
  );
  const freshMemberships = membershipValues.filter((v) => !alreadyHasMembership.has(v.memberId));
  if (freshMemberships.length > 0) await db.insert(memberships).values(freshMemberships).onConflictDoNothing();

  // ── MEMBER WEBSITE CHECKS ──────────────────────────────────────────────────
  // What the monthly reachability check (services/website-check.ts) leaves
  // behind, for five LISTED members with a website. Without them the "Broken
  // links on Find a therapist" report renders "Nothing here" on every dev
  // database and the member record's "Checked … · not answering" line never
  // appears, so neither can be reviewed or driven by a spec.
  //
  // One of each state the report has to tell apart: told (emailed after two
  // failed checks, still failing), failed once (nothing sent — one failure is a
  // blip), failed twice and emailed on this run, refused by a firewall
  // (`blocked`: a working site, which the report must NOT list), and plainly
  // fine. Dates are relative to the run so the rows read as a live check
  // rather than one that stopped on a fixed day.
  //
  // After the memberships, because "listed" needs a live one — the same
  // `listedInDirectory` the check itself queues on, so these five are people
  // the job would actually have looked at.
  const checkedNow = new Date();
  const checkDaysAgo = (n: number): Date => new Date(checkedNow.getTime() - n * 86_400_000);
  const listedWithSite = await db
    .select({ id: members.id, website: members.website })
    .from(members)
    .where(and(listedInDirectory(checkedNow), isNotNull(members.website)))
    .orderBy(asc(members.email))
    .limit(5);
  const CHECK_STATES: { outcome: "ok" | "broken" | "blocked"; statusCode: number | null; consecutiveFailures: number; notifiedAt: Date | null }[] = [
    { outcome: "broken", statusCode: 404, consecutiveFailures: 3, notifiedAt: checkDaysAgo(35) },
    { outcome: "broken", statusCode: null, consecutiveFailures: 1, notifiedAt: null },
    { outcome: "broken", statusCode: 503, consecutiveFailures: 2, notifiedAt: checkDaysAgo(4) },
    { outcome: "blocked", statusCode: 403, consecutiveFailures: 0, notifiedAt: null },
    { outcome: "ok", statusCode: 200, consecutiveFailures: 0, notifiedAt: null },
  ];
  const checkRows = listedWithSite.flatMap((m, i) => {
    // The FIRST address on the profile — `member_website_checks.url` is one
    // line of `members.website`, exactly as the job splits it.
    const url = websiteList(m.website ?? "")[0];
    const state = CHECK_STATES[i];
    return url && state ? [{ memberId: m.id, url, lastCheckedAt: checkDaysAgo(4), ...state }] : [];
  });
  if (checkRows.length > 0) {
    await db
      .insert(memberWebsiteChecks)
      .values(checkRows)
      .onConflictDoUpdate({
        target: [memberWebsiteChecks.memberId, memberWebsiteChecks.url],
        set: {
          outcome: sql`excluded.outcome`,
          statusCode: sql`excluded.status_code`,
          consecutiveFailures: sql`excluded.consecutive_failures`,
          lastCheckedAt: sql`excluded.last_checked_at`,
          notifiedAt: sql`excluded.notified_at`,
        },
      });
  }

  // Auth: dev logins (dev passwords only; prod sets its own). The superadmin is
  // the site configuration's dev owner, a real person (staff are members); the rest are dev fixtures so the
  // scoped-role section gating can be exercised in the e2e suite.
  const MEMBER_PW = "harbour-member";
  const STAFF_LOGINS: { email: string; first: string; last: string; role: MemberRole; password: string; ukcp?: boolean }[] = [
    { email: DEV_OWNER.email, first: DEV_OWNER.firstName, last: DEV_OWNER.lastName, role: "superadmin", password: "harbour-admin", ukcp: true },
    { email: mailbox("registrar"), first: "Ruth", last: "Ellison", role: "registration_admin", password: "harbour-registrar" },
    { email: mailbox("events-admin"), first: "Eve", last: "Naismith", role: "events_admin", password: "harbour-events" },
    { email: mailbox("journal-admin"), first: "Jules", last: "Marsh", role: "journal_admin", password: "harbour-journal" },
    { email: mailbox("emails-admin"), first: "Mia", last: "Calder", role: "emails_admin", password: "harbour-emails" },
    // website_editor is the tightest boundary in the whole matrix — the ONLY role
    // that sees no person record at all (lib/capabilities.ts) — so it is the one
    // an authorization test most needs.
    { email: mailbox("website-editor"), first: "Wes", last: "Tanner", role: "website_editor", password: "harbour-website" },
    // An Events admin for conferences only (docs/roles.md): the login that
    // proves a conference opens and every other event is refused.
    { email: mailbox("conference-organiser"), first: "Connie", last: "Ashdale", role: "conference_organiser", password: "harbour-conference" },
    // The UKCP file is this officer's, not the registrar's (Membership secretary;
    // docs/staff-permissions.md decisions 3 and 4), and they drive the
    // renewal-review demo below; the Treasurer holds the money.
    { email: mailbox("registration-officer"), first: "Rhona", last: "Pike", role: "registration_officer", password: "harbour-officer" },
    { email: mailbox("treasurer"), first: "Tobias", last: "Grant", role: "treasurer", password: "harbour-treasurer" },
    // The postal list and nothing else: the login that proves every other
    // screen and API refuses it.
    { email: mailbox("circular-editor"), first: "Hilary", last: "Carver", role: "circular_editor", password: "harbour-circular" },
    // Figures and no person: a Committee overview login to look at. What proves
    // that no record, list, payment or download opens for it is the capability
    // table and the staff-actions service sweep (tests/unit/committee-overview.test.ts),
    // not this login.
    { email: mailbox("committee-overview"), first: "Cora", last: "Whitlock", role: "committee_overview", password: "harbour-overview" },
  ];
  // 🛑 FIXED DEV PASSWORDS ARE FOR A LOCAL DATABASE ONLY. On any database that is
  // not on this machine (SEED_ALLOW_REMOTE=1) each login gets a random password,
  // printed once at the end, so a published seed never holds a working credential.
  // SEED_DEV_PASSWORDS=1 keeps the fixed ones on a throwaway remote database (the
  // public CI's service container), which the browser suite signs in to.
  const remoteSeed = process.env.SEED_ALLOW_REMOTE === "1" && process.env.SEED_DEV_PASSWORDS !== "1";
  const issued: { email: string; password: string }[] = [];
  const ensureCredential = async (memberId: string, password: string): Promise<boolean> => {
    const has = await db.select({ id: authCredentials.id }).from(authCredentials).where(eq(authCredentials.memberId, memberId)).limit(1);
    if (has.length > 0) return false;
    const chosen = remoteSeed ? randomBytes(12).toString("base64url") : password;
    await db.insert(authCredentials).values({ memberId, type: "password", hashedPassword: hashPassword(chosen) });
    if (remoteSeed) {
      const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
      issued.push({ email: m?.email ?? memberId, password: chosen });
    }
    return true;
  };
  for (const l of STAFF_LOGINS) {
    await db
      .insert(members)
      .values({ email: l.email, firstName: l.first, lastName: l.last, directoryOptIn: false, ukcpRegistered: l.ukcp ?? false })
      .onConflictDoNothing({ target: members.email });
    const [row] = await db.select({ id: members.id }).from(members).where(eq(members.email, l.email)).limit(1);
    if (!row) continue;
    await ensureCredential(row.id, l.password);
    await db.insert(memberRoles).values({ memberId: row.id, role: l.role }).onConflictDoNothing();
  }
  // The dev owner (superadmin) is a UK member too — mirror prod so the account dashboard's
  // membership card + auto-renewal controls are demoable/testable on the admin login.
  const [adamRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, DEV_OWNER.email)).limit(1);
  const ukTierId = tierIdBySlug.get("uk-member");
  if (adamRow && ukTierId) {
    const hasMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, adamRow.id)).limit(1);
    if (hasMs.length === 0) {
      // 🛑 THE RENEWAL DATE IS RELATIVE. A literal date eventually falls inside
      // the FOURTEEN-day auto window, and from then on signing in as the
      // superadmin is intercepted by the annual round on every non-admin page:
      // every spec that signs in as an admin and then visits a public page fails
      // on a date, with nothing in the diff to explain it.
      await db.insert(memberships).values({
        memberId: adamRow.id,
        tierId: ukTierId,
        status: "active",
        renewalType: "auto",
        startedAt: new Date(Date.now() - 2200 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() + 120 * 24 * 3600 * 1000),
      });
    }
  }
  // CONNIE IS A MEMBER TOO, as a conference organiser at the Society is. Her
  // dates follow the superadmin's, for the reasons above.
  const [connieRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("conference-organiser"))).limit(1);
  if (connieRow && ukTierId) {
    const hasMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, connieRow.id)).limit(1);
    if (hasMs.length === 0) {
      await db.insert(memberships).values({
        memberId: connieRow.id,
        tierId: ukTierId,
        status: "active",
        renewalType: "auto",
        startedAt: new Date(Date.now() - 900 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() + 120 * 24 * 3600 * 1000),
      });
    }
  }

  // A STUDENT login, so the member-facing student experience is demoable and
  // testable at all — the "are you still in training?" check only appears for
  // student-tier members, and every other seeded login is a full member, so without
  // this nobody (person or test) can reach it.
  //
  // 🛑 THIS PAIR ARE THE "ORDINARY MEMBER" FIXTURES, SO NOTHING MAY BE DUE OF
  // THEM, and that is why their dates are RELATIVE. A literal renewal date
  // drifts into the manual reminder window: the renewal banner then shows on
  // every page they open, and every spec that signs in as "an ordinary member"
  // tests a page carrying a renewal notice. Later the
  // same literal makes them OVERDUE, then lapsed, with `loginAsMember` proving
  // membership gates let a former member in.
  //
  // The overdue fixture below carries the same argument ("a literal would drift
  // past 30 days and turn this member into a lapsed one"). It applies with more
  // force here, because these two are the fixtures whose whole meaning is that
  // they are unremarkable. 120 days clears the widest window any cadence opens
  // (the free year's 60) twice over.
  const studentTierId = tierIdBySlug.get("student");
  await db
    .insert(members)
    .values({ email: mailbox("student"), firstName: "Sam", lastName: "Trainee", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [studentRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("student"))).limit(1);
  if (studentRow && studentTierId) {
    await ensureCredential(studentRow.id, "harbour-student");
    const hasStudentMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, studentRow.id)).limit(1);
    if (hasStudentMs.length === 0) {
      await db.insert(memberships).values({
        memberId: studentRow.id,
        tierId: studentTierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(Date.now() - 245 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() + 120 * 24 * 3600 * 1000),
      });
    }
  }

  // A QUALIFIED member login — the student's opposite number, and it exists for
  // the reason the student one does: a branch nobody can sign in as is a branch
  // nobody tests.
  //
  // 🛑 THE STUDENT CANNOT STAND IN FOR AN ORDINARY MEMBER. The student tier
  // carries no Find a therapist listing, so signing in as Sam Trainee reaches an
  // account page with no listing card and a welcome wizard with no Find a
  // therapist steps — the two things a spec about listings has to walk through.
  // `loginAsMember` (tests/e2e/_auth.ts) uses the student because its address is
  // fixed in this file; this one is fixed too, on the UK tier, and is what
  // `loginAsQualifiedMember` signs in as.
  //
  // Opted OUT with no postcode, exactly as the seeded admin is: a spec that
  // needs them listed arranges it and puts it back, and one that needs the
  // "not listed yet" state gets it without arranging anything.
  await db
    .insert(members)
    .values({ email: mailbox("qualified"), firstName: "Dana", lastName: "Whitfield", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [qualifiedRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("qualified"))).limit(1);
  if (qualifiedRow && ukTierId) {
    await ensureCredential(qualifiedRow.id, "harbour-qualified");
    const hasQualifiedMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, qualifiedRow.id)).limit(1);
    if (hasQualifiedMs.length === 0) {
      await db.insert(memberships).values({
        memberId: qualifiedRow.id,
        tierId: ukTierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(Date.now() - 245 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() + 120 * 24 * 3600 * 1000),
      });
    }
  }

  // An OVERDUE migrated member — inside the 30-day grace, so still displaying
  // Active, with the year they paid for already behind them.
  //
  // 🛑 THE ONE FIXTURE THAT DECIDES WHICH BUTTON THE ASK IS. A member with no
  // card and no subscription is offered card capture, which anchors a
  // subscription on their NEXT renewal date; past that date there is no anchor,
  // so they are offered "Renew now" instead. Both branches are drawn from
  // `isOverdueRenewal` on two screens, and neither can be reached without
  // somebody in this state to sign in as — the seeded student is the same shape
  // with a FUTURE date, which is the other half of the pair.
  //
  // 🛑 A RELATIVE DATE, deliberately. "Inside the grace window" is a fact about
  // today, not about a date: a literal would drift past 30 days and turn this
  // member into a lapsed one, taking the branch with it and reading as a broken
  // assertion. Ten days is far enough past to be unambiguous and far enough
  // inside the window to stay.
  //
  // 🛑 ON A TIER WITH NO STRIPE PRICE, DELIBERATELY. This member's one button
  // is "Renew now", which POSTs to `/api/membership/join` — and on the payments
  // e2e server that key is real enough for `createMembershipCheckout` to be
  // attempted, which would be a genuine request to api.stripe.com. UK member
  // carries a seeded `price_e2e_never_called` so the tier filter can be tested;
  // International carries none, so `startJoin` refuses this fixture with
  // `payments_not_live` before Stripe is reached, whatever any future spec does
  // with it. The safety is in the fixture rather than in every spec remembering.
  const overdueTierId = tierIdBySlug.get("intl-member");
  await db
    .insert(members)
    .values({ email: mailbox("overdue"), firstName: "Ruth", lastName: "Marchant", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [overdueRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("overdue"))).limit(1);
  if (overdueRow && overdueTierId) {
    await ensureCredential(overdueRow.id, "harbour-overdue");
    const hasOverdueMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, overdueRow.id)).limit(1);
    if (hasOverdueMs.length === 0) {
      await db.insert(memberships).values({
        memberId: overdueRow.id,
        tierId: overdueTierId,
        status: "active",
        // The WordPress import's shape: no subscription, no card, nothing that
        // renews it. That is what makes the ask necessary at all.
        renewalType: "manual",
        startedAt: new Date(Date.now() - 375 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() - 10 * 24 * 3600 * 1000),
      });
    }
  }

  // AN ABANDONED CHECKOUT: a `pending` membership that is not an application.
  //
  // 🛑 NO JOURNEY LEAVES A LOCAL DATABASE IN THIS STATE, so without a fixture
  // nobody can sign in as it. Ruth typed her card details, closed the tab, and
  // owes the Society nothing. Her row is what `isAbandonedJoin`
  // (services/membership-check.ts) recognises and its docstring specifies: her
  // ONLY membership, `pending`, `auto`, no `started_at`, no subscription id.
  // `renewalType` is the field that separates her from a free-year applicant,
  // whose row is `manual`.
  //
  // The account card must not call her a former member or offer "Rejoin" for a
  // Society she has never joined: she holds a membership row that is not live,
  // and gets "Continue to payment →".
  const abandonedTierId = tierIdBySlug.get("uk-member");
  await db
    .insert(members)
    .values({ email: mailbox("abandoned"), firstName: "Ruth", lastName: "Calder", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [abandonedRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("abandoned"))).limit(1);
  if (abandonedRow && abandonedTierId) {
    await ensureCredential(abandonedRow.id, "harbour-abandoned");
    const hasAbandonedMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, abandonedRow.id)).limit(1);
    if (hasAbandonedMs.length === 0) {
      await db.insert(memberships).values({
        memberId: abandonedRow.id,
        tierId: abandonedTierId,
        status: "pending",
        renewalType: "auto",
      });
    }
  }

  // ── The ANNUAL ROUND's logins ──────────────────────────────────────────────
  //
  // `/renew` is the same wizard in its other mode (lib/onboarding-steps.ts), and
  // the branch that matters is the payment step: it says something different to
  // a member whose card will be charged, to one who has just moved tier, and to
  // one who is never charged at all. Each needs a member to sign in as.
  //
  // 🛑 RELATIVE DATES, like the overdue fixture above. The annual round only
  // opens inside the renewal window — the still-training question is gated on
  // `MEMBERSHIP_MANUAL_OFFSETS` (30 days) and refuses an answer outside it — so
  // a literal date would put these members outside their own flow a month
  // after it was typed, and the specs would read as a broken wizard.
  const renewUkTierId = tierIdBySlug.get("uk-member");
  const renewStudentTierId = tierIdBySlug.get("student");
  const inTwentyDays = new Date(Date.now() + 20 * 24 * 3600 * 1000);
  // 🛑 THE AUTO-RENEWER NEEDS ITS OWN DATE. `inTwentyDays` is sized against
  // `MEMBERSHIP_MANUAL_OFFSETS` (30 days), but an auto-renewer's window is
  // `MEMBERSHIP_AUTO_OFFSETS`, which is FOURTEEN: at twenty days out an
  // auto-renewer sits outside their own window, `requiredActionFor` answers
  // "nothing due", and signing in never reaches `/renew`. Read every window
  // against the offsets that apply to that member's shape.
  const inTenDays = new Date(Date.now() + 10 * 24 * 3600 * 1000);

  // 1. AUTO-RENEWING, WITH A CARD. The confirmation case, and the commonest one
  //    after cut-over: Stripe will take the money whether or not they open the
  //    page, so the step exists to say so before it happens.
  await db
    .insert(members)
    .values({ email: mailbox("renew-auto"), firstName: "Priya", lastName: "Raman", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [renewAutoRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("renew-auto"))).limit(1);
  if (renewAutoRow && renewUkTierId) {
    await ensureCredential(renewAutoRow.id, "harbour-renew-auto");
    const has = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, renewAutoRow.id)).limit(1);
    if (has.length === 0) {
      await db.insert(memberships).values({
        memberId: renewAutoRow.id,
        tierId: renewUkTierId,
        status: "active",
        renewalType: "auto",
        // A subscription id that no Stripe call is ever made against — the
        // payments e2e server has a key real enough to try, so a plausible-
        // looking id would be a request to api.stripe.com.
        stripeSubscriptionId: "sub_e2e_never_called_renew_auto",
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 10,
        cardExpYear: 2030,
        startedAt: new Date(Date.now() - 345 * 24 * 3600 * 1000),
        // Ten days, not twenty: inside the FOURTEEN-day auto window. See above.
        currentPeriodEnd: inTenDays,
      });
    }
  }

  // 1b. AN AUTO-RENEWER NOTHING IS ASKING ANYTHING OF.
  //
  // 🛑 THE ACCOUNT CARD'S TOGGLE NEEDS A MEMBER NO ONE-WAY DOOR OWNS. "Turn off
  // auto-renewal" is drawn only when `awaitsCard` is false —
  // `mem.manageable && !introYear && !awaitingCard` in account.astro — which
  // means a live subscription: an `auto` row with nothing charging it is asked
  // for a card instead, and the seeded admin is that shape.
  //
  // The auto-renewer above has a subscription and sits inside the fourteen-day
  // reminder window on purpose, for the annual-round specs, and confirming a cycle is a one-way door the annual-round
  // specs spend. Borrowing that member would take the cycle out from under them.
  //
  // So: the same shape, dated 200 days out — outside every offset in
  // `lib/renewal-reminders.ts`, and therefore never bannered, never reminded and
  // never due. Nothing else signs in as this member.
  const subscribedEmail = mailbox("subscribed");
  await db
    .insert(members)
    .values({ email: subscribedEmail, firstName: "Naomi", lastName: "Aldridge", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [subscribedRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, subscribedEmail)).limit(1);
  if (subscribedRow && renewUkTierId) {
    await ensureCredential(subscribedRow.id, "harbour-subscribed");
    const has = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, subscribedRow.id)).limit(1);
    if (has.length === 0) {
      await db.insert(memberships).values({
        memberId: subscribedRow.id,
        tierId: renewUkTierId,
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: "sub_e2e_never_called_subscribed",
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 10,
        cardExpYear: 2030,
        startedAt: new Date(Date.now() - 165 * 24 * 3600 * 1000),
        // 200 days: past the loosest cadence (the free year's 60), so no window
        // of any kind is open on this member.
        currentPeriodEnd: new Date(Date.now() + 200 * 24 * 3600 * 1000),
      });
    }
  }

  // 2. A STUDENT ABOUT TO FINISH TRAINING. The one member in the whole flow who
  //    is charged MORE than last year, which is why the payment step has to
  //    name what changed. Inside the 30-day window, so the question is due.
  await db
    .insert(members)
    .values({ email: mailbox("finishing"), firstName: "Tomas", lastName: "Bergqvist", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [finishingRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("finishing"))).limit(1);
  if (finishingRow && renewStudentTierId) {
    await ensureCredential(finishingRow.id, "harbour-finishing");
    const has = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, finishingRow.id)).limit(1);
    if (has.length === 0) {
      await db.insert(memberships).values({
        memberId: finishingRow.id,
        tierId: renewStudentTierId,
        status: "active",
        // Manual and card-less: the import's shape, and the shape a student who
        // has never paid by card is in. Their move to the full rate therefore
        // has no subscription to re-price, which is the branch that proves the
        // tier row alone carries the new price into the renewal.
        renewalType: "manual",
        startedAt: new Date(Date.now() - 345 * 24 * 3600 * 1000),
        currentPeriodEnd: inTwentyDays,
      });
    }
  }

  // 3. A STUDENT WHOSE GRANTED FREE YEAR IS ENDING. Model (ii)
  //    (docs/membership-tiers.md (d)): a membership row and nothing else — no
  //    Stripe customer, no subscription, no card — with `introductory_until`
  //    stamped at the anniversary. Year two is the first time they are asked
  //    for money at all, and the renewal simply does not happen without it.
  //
  // 🛑 THIS DOES NOT SWITCH THE OFFER ON. `membership_tiers
  //    .introductory_free_months` stays null on every tier: nobody has decided
  //    to give a year away. A granted year is a fact about one MEMBERSHIP.
  await db
    .insert(members)
    .values({ email: mailbox("freeyear-ending"), firstName: "Sofia", lastName: "Marchetti", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [freeYearEndingRow] = await db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.email, mailbox("freeyear-ending")))
    .limit(1);
  if (freeYearEndingRow && renewStudentTierId) {
    await ensureCredential(freeYearEndingRow.id, "harbour-freeyear-ending");
    const has = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, freeYearEndingRow.id)).limit(1);
    if (has.length === 0) {
      await db.insert(memberships).values({
        memberId: freeYearEndingRow.id,
        tierId: renewStudentTierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(Date.now() - 345 * 24 * 3600 * 1000),
        currentPeriodEnd: inTwentyDays,
        // The stamp and the period end are the SAME date, which is what
        // `isFirstYearEnding` recognises: the period now closing is the free
        // one, because a paid renewal has not yet pushed the end past the stamp.
        introductoryUntil: inTwentyDays,
      });
    }
  }

  // 4. A LIFE MEMBER. Granted, never billed, and still asked everything else:
  //    they confirm their contact details and their Find a therapist listing
  //    like anyone else. They have no renewal date at all, so the annual round
  //    dates them off the anniversary of `started_at` — which is the whole
  //    reason `lifeCycleEnd` exists.
  const renewLifeTierId = tierIdBySlug.get("life");
  await db
    .insert(members)
    .values({ email: mailbox("life"), firstName: "Margaret", lastName: "Okonjo", directoryOptIn: false })
    .onConflictDoNothing({ target: members.email });
  const [lifeLoginRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("life"))).limit(1);
  if (lifeLoginRow && renewLifeTierId) {
    await ensureCredential(lifeLoginRow.id, "harbour-life");
    const has = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, lifeLoginRow.id)).limit(1);
    if (has.length === 0) {
      await db.insert(memberships).values({
        memberId: lifeLoginRow.id,
        tierId: renewLifeTierId,
        status: "active",
        renewalType: "manual",
        // Twelve years, and the anniversary SEVENTEEN DAYS PAST: the cycle has
        // opened and she has not confirmed it, so she is due (see `renewalIsDue`
        // in services/required-actions.ts).
        //
        // 🛑 STATED, NOT ARRIVED AT. Built from the calendar, so the offset means
        // what it says and a reader can change it to test the other side of the
        // anniversary without counting leap years.
        //
        // `current_period_end` is deliberately NULL — that is what a granted
        // membership looks like, and what the anniversary has to stand in for.
        startedAt: new Date(Date.UTC(new Date().getUTCFullYear() - 12, new Date().getUTCMonth(), new Date().getUTCDate() - 17)),
      });
    }
  }

  // A LAPSED login — signed in, and not a member.
  //
  // 🛑 THE ONE READER EVERY GATE ON THIS SITE EXISTS TO CATCH. The journal
  // paywall, the event recordings and the members-only archive all test an
  // ACTIVE membership, so the case that distinguishes them from "signed in"
  // needs a fixture: every other seeded login is staff (entitled by role) or a
  // member in good standing, and signing in as either proves nothing about a
  // lapsed member.
  //
  // 🛑 SHE IS OPTED IN TO FIND A THERAPIST, AND THAT IS THE POINT.
  //
  // The opt-in is CONSENT and nothing clears it when a membership ends —
  // `lapse-memberships.ts` writes the status and touches nothing else, and only
  // archiving turns the flag off, two years later. So the real state of a former
  // member is exactly this: switch on, invisible to the public, listing intact
  // and waiting for a renewal. `/account` must not read the flag alone and tell
  // her she is listed while `services/directory.ts` requires an active
  // membership. A postcode and a town come with it because the listing
  // invariant refuses an opt-in with nowhere to be, and without them the panel
  // shows a red "add your postcode" instead of the sentence under test.
  const lapsedTierId = tierIdBySlug.get("uk-member");
  await db
    .insert(members)
    .values({
      email: mailbox("lapsed"),
      firstName: "Lena",
      lastName: "Prior",
      slug: "lena-prior",
      directoryOptIn: true,
      accreditation: "UKCP",
      bio: "Lena Prior is an existential psychotherapist working in Bristol.",
      languages: "English",
      town: "Bristol",
      country: "United Kingdom",
      postcode: "BS8 1TH",
      latitude: 51.4545,
      longitude: -2.6055,
      placedCountry: "United Kingdom",
      placedNation: "England",
    })
    .onConflictDoNothing({ target: members.email });
  const [lapsedRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("lapsed"))).limit(1);
  if (lapsedRow && lapsedTierId) {
    await ensureCredential(lapsedRow.id, "harbour-lapsed");
    const hasLapsedMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, lapsedRow.id)).limit(1);
    if (hasLapsedMs.length === 0) {
      // `lapsed`, not `cancelled`: the commonest way to stop being a member is
      // to not renew. The partial unique index only covers ACTIVE rows, so this
      // one has nothing to conflict with — hence the explicit guard above,
      // which is why the block reads the way the student one does.
      await db.insert(memberships).values({
        memberId: lapsedRow.id,
        tierId: lapsedTierId,
        status: "lapsed",
        renewalType: "manual",
        startedAt: parseDate("1 Oct 2023"),
        currentPeriodEnd: parseDate("1 Oct 2024"),
      });
    }
    // TWO RUNS WITH A GAP BETWEEN THEM — the history "N years a member" is
    // derived from, and the shape that tells the right answer from the wrong one.
    // Lena first joined in 2019 and has been a member for three years, not the
    // six that have passed since; account age would say nought, because her row
    // was created by this seed today.
    //
    // Hand-written because the reconciler cannot produce them: it opens a period
    // for an ACTIVE membership and closes it when that ends, so somebody who
    // lapsed before it ever ran has no history at all. These are the rows the
    // cut-over's WordPress import writes (scripts/migrate/import-membership-history.ts)
    // for the 171 people with rejoin history.
    const hasPeriods = await db.select({ id: membershipPeriods.id }).from(membershipPeriods).where(eq(membershipPeriods.memberId, lapsedRow.id)).limit(1);
    if (hasPeriods.length === 0) {
      await db.insert(membershipPeriods).values([
        { memberId: lapsedRow.id, tierId: lapsedTierId, startedAt: parseDate("1 Oct 2019"), endedAt: parseDate("1 Oct 2021"), endedReason: "not renewed", source: "harbour" as const },
        { memberId: lapsedRow.id, tierId: lapsedTierId, startedAt: parseDate("1 Oct 2023"), endedAt: parseDate("1 Oct 2024"), endedReason: "not renewed", source: "harbour" as const },
      ]);
    }
  }

  // A MEMBER IN THE SHAPE THE REGISTER HOLDS HER: `country` reads "United
  // Kingdom" — the WordPress billing default that came across for most of the
  // import — over a town in County Clare and no postcode. The town geocodes to
  // Ireland, so where the address PLACES her is Ireland and that is what the
  // rail, the map, the report and her record say; the typed country stays on
  // the row, visible beside it, and is fixed by fixing the address. The
  // coordinates and the country are the real Nominatim answer for "Carrickmara
  // co.clare" (tests/fixtures/geocode/nominatim-addr-carrickmara-co-clare.json), the
  // same row seed-geocode-cache.ts puts in the cache.
  //
  // Seeded rather than arranged by a spec because the point is a REVIEWABLE
  // register: without her, every seeded member's placed and typed countries
  // agree, and the screen that tells them apart never shows.
  const carrickmaraTierId = tierIdBySlug.get("uk-member");
  const carrickmaraEmail = "niamh.keane@example.org";
  await db
    .insert(members)
    .values({
      email: carrickmaraEmail,
      firstName: "Niamh",
      lastName: "Keane",
      slug: "niamh-keane",
      directoryOptIn: true,
      accreditation: "UKCP",
      bio: "Niamh Keane is an existential psychotherapist working in Carrickmara, County Clare.",
      languages: "English, Irish",
      town: "Carrickmara co.clare",
      country: "United Kingdom",
      postcode: null,
      latitude: 52.741,
      longitude: -9.512,
      placedCountry: "Ireland",
      placedNation: null,
    })
    .onConflictDoNothing({ target: members.email });
  const [carrickmaraRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, carrickmaraEmail)).limit(1);
  if (carrickmaraRow && carrickmaraTierId) {
    const hasMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, carrickmaraRow.id)).limit(1);
    if (hasMs.length === 0) {
      await db.insert(memberships).values({
        memberId: carrickmaraRow.id,
        tierId: carrickmaraTierId,
        status: "active",
        renewalType: "manual",
        startedAt: seedDate("12 Mar 2021"),
        currentPeriodEnd: seedDate("12 Mar 2027"),
      });
    }
  }

  // THE ADDRESSES THAT COULD NOT BE PLACED, one of each class the register
  // holds, so the report, the People rail's "Not placed" option and the
  // record's reason line all have something to show on any dev database, and
  // a Retry re-asks a row whose answer is in the cache (seed-geocode-cache.ts)
  // rather than on the wire.
  //
  //  · A JERSEY POSTCODE, which is not a UK postcode: placed by Nominatim as
  //    "St Helier, Jersey" (the real answer, nominatim-addr-st-helier-jersey.json)
  //    and filed under Jersey — its own country, never the UK or a nation.
  //    The typed country is "United Kingdom", the WordPress default.
  //  · A NONSENSE POSTCODE ("MI6 9RE" is on the register) — the postcode
  //    service answers 404: "Postcode not known to the postcode service".
  //  · A FOREIGN TOWN NOMINATIM DOES NOT FIND ("Est Harlow, Nova Scotia" is on
  //    the register, East Harlow misspelt): "Town not found".
  //  · NOTHING TO PLACE — a country and no postcode or town.
  //
  // Attempt dates are fixed so a Retry is visible as "today".
  const unplacedUkTierId = tierIdBySlug.get("uk-member");
  const unplacedIntlTierId = tierIdBySlug.get("intl-member");
  const unplacedSeed: { row: typeof members.$inferInsert; tierId: string | undefined }[] = [
    {
      tierId: unplacedUkTierId,
      row: {
        email: "georgina.lebrun@example.org",
        firstName: "Georgina",
        lastName: "Le Brun",
        slug: "georgina-le-brun",
        directoryOptIn: true,
        accreditation: "UKCP",
        bio: "Georgina Le Brun is an existential psychotherapist working in St Helier, Jersey.",
        languages: "English, French",
        town: "St Helier",
        country: "United Kingdom",
        postcode: "JE2 3JS",
        latitude: 49.1856637,
        longitude: -2.1102277,
        placedCountry: "Jersey",
        placedNation: null,
        placedAttemptedAt: parseDate("5 Sep 2026"),
        placedFailure: null,
      },
    },
    {
      tierId: unplacedUkTierId,
      row: {
        email: "rowan.ashby@example.org",
        firstName: "Rowan",
        lastName: "Ashby",
        slug: "rowan-ashby",
        directoryOptIn: false,
        accreditation: "UKCP",
        bio: "Rowan Ashby is an existential psychotherapist working in Manchester.",
        languages: "English",
        town: "Manchester",
        country: "United Kingdom",
        postcode: "MI6 9RE",
        latitude: null,
        longitude: null,
        placedCountry: null,
        placedNation: null,
        placedAttemptedAt: parseDate("5 Sep 2026"),
        placedFailure: "postcode_unknown",
      },
    },
    {
      tierId: unplacedIntlTierId,
      row: {
        email: "hollis.dunmore@example.org",
        firstName: "Hollis",
        lastName: "Dunmore",
        slug: "hollis-dunmore",
        directoryOptIn: false,
        accreditation: "Other",
        bio: "Hollis Dunmore is an existential counsellor working in Nova Scotia.",
        languages: "English",
        town: "Est Harlow, Nova Scotia",
        country: "Canada",
        postcode: null,
        latitude: null,
        longitude: null,
        placedCountry: null,
        placedNation: null,
        placedAttemptedAt: parseDate("5 Sep 2026"),
        placedFailure: "town_not_found",
      },
    },
    {
      tierId: unplacedUkTierId,
      row: {
        email: "ines.varga@example.org",
        firstName: "Ines",
        lastName: "Varga",
        slug: "ines-varga",
        directoryOptIn: false,
        accreditation: "BACP",
        bio: "Ines Varga is an existential psychotherapist.",
        languages: "English, Hungarian",
        town: null,
        country: "United Kingdom",
        postcode: null,
        latitude: null,
        longitude: null,
        placedCountry: null,
        placedNation: null,
        placedAttemptedAt: null,
        placedFailure: null,
      },
    },
  ];
  for (const { row, tierId } of unplacedSeed) {
    await db.insert(members).values(row).onConflictDoNothing({ target: members.email });
    const [existing] = await db.select({ id: members.id }).from(members).where(eq(members.email, row.email)).limit(1);
    if (!existing || !tierId) continue;
    const hasMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, existing.id)).limit(1);
    if (hasMs.length === 0) {
      await db.insert(memberships).values({
        memberId: existing.id,
        tierId,
        status: "active",
        renewalType: "manual",
        startedAt: seedDate("3 Feb 2022"),
        currentPeriodEnd: seedDate("3 Feb 2027"),
      });
    }
  }

  // An ARCHIVED person — the one who cannot sign in at all.
  //
  // 🛑 THE LAPSED FIXTURE ABOVE CANNOT STAND IN FOR THIS ONE, for the same
  // reason it could not stand in for the member. A lapsed person is signed in
  // and refused by the gates; an archived person is refused at the door
  // (`canSignIn`, member-archive.ts), so every journey that starts "sign in
  // first" is closed to them, and rejoining online has to work without one.
  //
  // It carries a CREDENTIAL deliberately, which reads like a contradiction and
  // is the point: the password is real and correct and sign-in still refuses
  // it. That is what makes the refusal testable, and it is what makes the
  // rejoin work — once a payment reinstates the record, this same password
  // signs them in, which is why the join flow never has to touch it.
  const archivedTierId = tierIdBySlug.get("uk-member");
  await db
    .insert(members)
    .values({
      email: mailbox("archived"),
      firstName: "Arthur",
      lastName: "Kaye",
      // Both consents OFF, because archiving turns them off and keeps no record
      // of what they were (§29). `marketingOptIn` must be written explicitly —
      // the column DEFAULTS TRUE for migrated members, so leaving it out would
      // seed a state `archiveMember` cannot produce.
      directoryOptIn: false,
      marketingOptIn: false,
      filingState: "archived",
      archivedAt: parseDate("1 Oct 2026"),
      // Null = the automatic job filed it, not a person.
      archivedBy: null,
      archivedReason: "Lapsed 24 months",
    })
    .onConflictDoNothing({ target: members.email });
  const [archivedRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("archived"))).limit(1);
  if (archivedRow && archivedTierId) {
    await ensureCredential(archivedRow.id, "harbour-archived");
    const hasArchivedMs = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, archivedRow.id)).limit(1);
    if (hasArchivedMs.length === 0) {
      // Lapsed, never active: archived + active is the pair the whole audit
      // exists to prevent, and `archiveMember` refuses to create it.
      await db.insert(memberships).values({
        memberId: archivedRow.id,
        tierId: archivedTierId,
        status: "lapsed",
        renewalType: "manual",
        startedAt: parseDate("1 Oct 2022"),
        currentPeriodEnd: parseDate("1 Oct 2023"),
      });
    }
  }

  // A bulk fixture member gets a login too, so the non-admin experience is
  // demoable: DEV_MEMBER_EMAIL, the same person on a fresh seed and a re-seed.
  const [memberRow] = await db.select({ id: members.id, email: members.email }).from(members).where(eq(members.email, DEV_MEMBER_EMAIL)).limit(1);
  if (memberRow) await ensureCredential(memberRow.id, MEMBER_PW);

  // Demo donations (contributions, type=donation) — guarded so re-runs don't
  // duplicate. A mix of member-linked and anonymous/external donors, two funds.
  let donationCount = 0;
  const existingDonations = await db.select({ id: contributions.id }).from(contributions).where(eq(contributions.type, "donation")).limit(1);
  if (existingDonations.length === 0) {
    // 🛑 ORDERED, AND MEMBERS ONLY. Without an ORDER BY, which eight people the
    // demo donations attach to is whatever Postgres returns that day, and staff
    // logins and partner-organisation contacts with no membership would make the
    // "Donors who aren't members" view below a different size on every fresh
    // install, which no test can assert. These eight are CURRENT members —
    // `liveMembership`, the shared predicate, not a status string: the fixture
    // holds lapsed and cancelled memberships too, and "has a membership row"
    // would let two of them into the view by accident. The people who donate
    // WITHOUT being members are seeded deliberately, further down, and are the
    // only ones the view finds.
    const linkMembers = await db
      .select({ id: members.id, first: members.firstName, last: members.lastName, address: members.address, town: members.town, postcode: members.postcode })
      .from(members)
      .innerJoin(memberships, and(eq(memberships.memberId, members.id), liveMembership(new Date())))
      .where(holdsNoStaffRole())
      .orderBy(asc(members.email))
      .limit(8);
    // The fund's KEY, as the giving pages and the WordPress import store it;
    // lib/donations.ts names it on screen.
    const BURSARY: DonationFund = "bursary";
    const GENERAL: DonationFund = "general";
    // `refund` is the amount actually returned. A refunded row MUST carry one:
    // the money rule is net = settled minus refunded, and a refunded row with no
    // refund amount reads as full income (coalesce(refund, 0)). Without it every
    // "Refunded" figure on every report is £0 on a seeded database, and the
    // refund arm of the rule cannot be seen on any screen locally.
    // `giftAid` is a DECLARATION, written below into gift_aid_declarations as the
    // forms write one: a member's from the address on their record, a guest's
    // from what they typed. A guest who declares has a name, so no "Anonymous"
    // gift carries Gift Aid, and a trust cannot declare at all.
    type Guest = { name: string; address: string; postcode: string };
    type D = { amount: number; fund: DonationFund; date: string; status: "succeeded" | "pending" | "refunded"; giftAid: boolean; memberIdx?: number; donorName?: string; declarant?: Guest; message?: string; refund?: number };
    const DONATIONS: D[] = [
      { amount: 2500, fund: BURSARY, date: "2026-05-02", status: "succeeded", giftAid: true, memberIdx: 0, message: "In memory of a much-missed supervisor." },
      { amount: 10000, fund: BURSARY, date: "2026-04-18", status: "succeeded", giftAid: true, donorName: "Imogen Thwaite", declarant: { name: "Imogen Thwaite", address: "14 Wrenfold Lane, Ashby Cleeve", postcode: "KX7 2PL" } },
      { amount: 5000, fund: GENERAL, date: "2026-03-30", status: "succeeded", giftAid: false, memberIdx: 1 },
      { amount: 2000, fund: BURSARY, date: "2026-03-12", status: "succeeded", giftAid: true, memberIdx: 2 },
      { amount: 1500, fund: GENERAL, date: "2026-02-21", status: "succeeded", giftAid: false, donorName: "M. Hollis" },
      { amount: 7500, fund: BURSARY, date: "2026-02-05", status: "refunded", giftAid: false, memberIdx: 3, message: "Duplicate payment, refunded.", refund: 7500 },
      { amount: 3000, fund: BURSARY, date: "2026-01-19", status: "succeeded", giftAid: true, memberIdx: 4 },
      { amount: 1000, fund: GENERAL, date: "2025-12-20", status: "succeeded", giftAid: false, donorName: "Anonymous" },
      { amount: 4000, fund: BURSARY, date: "2025-11-28", status: "succeeded", giftAid: true, memberIdx: 5 },
      { amount: 2500, fund: GENERAL, date: "2025-11-03", status: "succeeded", giftAid: false, memberIdx: 6 },
      { amount: 6000, fund: BURSARY, date: "2025-10-14", status: "succeeded", giftAid: false, donorName: "The Linden Trust" },
      { amount: 500, fund: GENERAL, date: "2025-09-22", status: "pending", giftAid: false, memberIdx: 7, message: "Standing order: first payment." },
      { amount: 12000, fund: BURSARY, date: "2025-08-30", status: "succeeded", giftAid: true, donorName: "Daniel Okafor", declarant: { name: "Daniel Okafor", address: "3 Corriemuir Terrace, Glenarrow", postcode: "FV3 9QD" }, message: "For student bursaries." },
      { amount: 2000, fund: GENERAL, date: "2025-07-15", status: "succeeded", giftAid: false, donorName: "R. Swann" },
    ];
    const donationValues = DONATIONS.map((d) => ({
      memberId: d.memberIdx != null ? (linkMembers[d.memberIdx]?.id ?? null) : null,
      type: "donation" as const,
      amountPennies: d.amount,
      status: d.status,
      // A refunded row without these two is incoherent, and the reports read them.
      refundAmountPennies: d.status === "refunded" ? (d.refund ?? d.amount) : null,
      refundedAt: d.status === "refunded" ? new Date(`${d.date}T12:00:00Z`) : null,
      createdAt: new Date(`${d.date}T12:00:00Z`),
      metadata: { fund: d.fund, donorName: d.donorName, message: d.message },
    }));
    const inserted = await db.insert(contributions).values(donationValues).onConflictDoNothing().returning({ id: contributions.id });
    donationCount = donationValues.length;
    const declarations = DONATIONS.flatMap((d, i) => {
      const contributionId = inserted[i]?.id;
      if (!d.giftAid || !contributionId) return [];
      const m = d.memberIdx != null ? linkMembers[d.memberIdx] : undefined;
      const who = d.declarant ?? (m ? { name: `${m.first ?? ""} ${m.last ?? ""}`.trim(), address: [m.address, m.town].filter(Boolean).join(", "), postcode: m.postcode ?? "" } : null);
      if (!who?.name || !who.address) return [];
      return [{ contributionId, memberId: m?.id ?? null, declaredAt: new Date(`${d.date}T12:00:00Z`), declarantName: who.name, declarantAddress: who.address, declarantPostcode: who.postcode || null }];
    });
    if (declarations.length > 0) await db.insert(giftAidDeclarations).values(declarations).onConflictDoNothing();
  }

  // 🛑 THE OTHER CONTRIBUTION TYPES, so a seeded database holds more than
  // donations: the member record labels each type, Income by type and the Sales
  // report's type column need more than one row to review, and the money list's
  // KIND facet hides itself with one kind present (liveFacetOptions). Event
  // tickets come later, with the events they are for (`seedTicketPayments`).
  //
  // Guarded on its own existence rather than on `contributions` being empty, so
  // it arrives on a database that already has the donations above.
  let otherPaymentCount = 0;
  const existingOther = await db.select({ id: contributions.id }).from(contributions).where(ne(contributions.type, "donation")).limit(1);
  if (existingOther.length === 0) {
    // 🛑 THE NAMED FIXTURES ARE EXCLUDED, because for some of them a payment is
    // a CONTRADICTION rather than noise. The pool is "the first eight members
    // by email", and `abandoned@` sorts near the front: the fixture whose whole
    // point is "started a join and never paid a penny" would hold a succeeded
    // subscription in Recent activity on the very card that says nothing has
    // been paid. Every login fixture is kept out: they exist to be one state
    // each, and the synthetic history is for the synthetic members.
    const payers = await db
      .select({ id: members.id })
      .from(members)
      .where(and(holdsNoStaffRole(), notLike(members.email, ORG_LOGIN_LIKE)))
      .orderBy(asc(members.email))
      .limit(8);
    type P = {
      type: "subscription" | "registration_fee" | "article_purchase" | "issue_purchase";
      amount: number;
      date: string;
      payerIdx?: number;
      donorName?: string;
    };
    const PAYMENTS: P[] = [
      { type: "subscription", amount: 5000, date: "2026-08-01", payerIdx: 0 },
      { type: "subscription", amount: 6000, date: "2026-07-14", payerIdx: 1 },
      { type: "subscription", amount: 3500, date: "2026-06-02", payerIdx: 2 },
      { type: "subscription", amount: 5000, date: "2026-04-09", payerIdx: 3 },
      { type: "subscription", amount: 5000, date: "2026-01-26", payerIdx: 4 },
      { type: "subscription", amount: 3500, date: "2025-11-11", payerIdx: 5 },
      { type: "registration_fee", amount: 5500, date: "2026-07-21", payerIdx: 0 },
      { type: "registration_fee", amount: 5500, date: "2026-03-04", payerIdx: 2 },
      { type: "article_purchase", amount: 1200, date: "2026-08-12", donorName: "K. Lindqvist" },
      { type: "article_purchase", amount: 1200, date: "2026-03-27", payerIdx: 5 },
      { type: "issue_purchase", amount: 2400, date: "2025-12-05", donorName: "Birkbeck Library" },
    ];
    const paymentValues = PAYMENTS.map((p) => ({
      memberId: p.payerIdx != null ? (payers[p.payerIdx]?.id ?? null) : null,
      type: p.type,
      amountPennies: p.amount,
      status: "succeeded" as const,
      createdAt: new Date(`${p.date}T12:00:00Z`),
      // No `fund` and no `giftAid`: neither can attach to a payment that is not a
      // gift, and writing them would put "General fund" on a subscription.
      metadata: { donorName: p.donorName },
    }));
    await db.insert(contributions).values(paymentValues).onConflictDoNothing();
    otherPaymentCount = paymentValues.length;
  }

  // People who are not members: speakers, press, a supplier and so on. Each is
  // a person like everyone else, filed as a contact, with no marketing consent.
  // What kind of person they are is not written on them: People derives it from
  // real records instead.
  const seededContacts: { fullName?: string; firstName: string; lastName: string; email: string }[] = [
    { firstName: "Naomi", lastName: "Frankel", email: "naomi.frankel@example.com" },
    { firstName: "Daniel", lastName: "Vrettos", email: "d.vrettos@example.com" },
    // A title is part of the name, never the first name (lib/member-name.ts).
    { fullName: "Prof. Tomas Bauer", firstName: "Tomas", lastName: "Bauer", email: "t.bauer@example.net" },
    { fullName: "Dr Aisha Mensah", firstName: "Aisha", lastName: "Mensah", email: "a.mensah@example.org" },
    { firstName: "Rowan", lastName: "Pearce", email: "rowan@example.com" },
    { firstName: "Helen", lastName: "Cartwright", email: "h.cartwright@example.net" },
    { firstName: "CEC College", lastName: "(UKCP)", email: "college@example.org" },
    { firstName: "NSPC", lastName: "Admissions", email: "admissions@example.org" },
    { firstName: "Bramble", lastName: "Print", email: "sales@example.com" },
    { firstName: "The Linden", lastName: "Trust", email: "grants@example.org" },
    { firstName: "Sam", lastName: "Okoye", email: "sam.okoye@example.com" },
  ];
  for (const c of seededContacts) {
    await db
      .insert(members)
      .values({ email: c.email.toLowerCase(), fullName: c.fullName ?? null, firstName: c.firstName, lastName: c.lastName, marketingOptIn: false, filingState: "contact" })
      .onConflictDoNothing({ target: members.email });
  }

  // ── DONORS WHO AREN'T MEMBERS, and the campaign that thanks them ──────────
  //
  // The Society's most awkward gap in the register: people who give it money
  // and have no membership to show for it, because "donated" lives in
  // `contributions` and "is a member" lives two tables away.
  //
  // Seeded as three real shapes rather than a number, because they want
  // different letters and the office should see that on the preview:
  //  · a FORMER member who kept giving after her membership lapsed — the one an
  //    invitation to rejoin is actually for;
  //  · a prospect who has given but never joined;
  //  · a funder, which is an organisation and will never be a member at all —
  //    the reason the campaign says "and an invitation", not "join now".
  //
  // The donations are LINKED to those person records, so the money does not
  // show as anonymous on a record that exists (the Linden Trust).
  const DONOR_NON_MEMBERS: { email: string; amount: number; fund: DonationFund; date: string; message?: string }[] = [
    { email: mailbox("lapsed"), amount: 3000, fund: "bursary", date: "2026-06-11", message: "Still glad the Society is there." },
    { email: "naomi.frankel@example.com", amount: 1500, fund: "general", date: "2026-04-22" },
    { email: "grants@example.org", amount: 6000, fund: "bursary", date: "2026-02-03", message: "For student bursaries." },
  ];
  for (const d of DONOR_NON_MEMBERS) {
    const [person] = await db.select({ id: members.id }).from(members).where(eq(members.email, d.email)).limit(1);
    if (!person) continue;
    const already = await db
      .select({ id: contributions.id })
      .from(contributions)
      .where(and(eq(contributions.memberId, person.id), eq(contributions.type, "donation")))
      .limit(1);
    if (already.length > 0) continue;
    await db.insert(contributions).values({
      memberId: person.id,
      type: "donation" as const,
      amountPennies: d.amount,
      status: "succeeded" as const,
      createdAt: new Date(`${d.date}T12:00:00Z`),
      metadata: { fund: d.fund, message: d.message },
    });
  }

  // The saved view itself, shared, so the composer offers it. Guarded by name.
  const [existingDonorView] = await db.select({ id: savedViews.id }).from(savedViews).where(eq(savedViews.name, DONOR_VIEW_NAME)).limit(1);
  if (!existingDonorView) {
    await db.insert(savedViews).values({ name: DONOR_VIEW_NAME, scope: "shared", ownerId: null, filter: DONOR_VIEW_FILTER });
  }

  // And the letter. A saved campaign template is name + subject + blocks; the
  // audience is chosen per send, never stored on it (see docs/email-crm.md), so
  // this is content only and the office picks the view above when it sends.
  const [existingThankYou] = await db.select({ id: emailCampaignTemplates.id }).from(emailCampaignTemplates).where(eq(emailCampaignTemplates.name, DONOR_TEMPLATE_NAME)).limit(1);
  if (!existingThankYou) {
    await db.insert(emailCampaignTemplates).values({ name: DONOR_TEMPLATE_NAME, subject: DONOR_TEMPLATE_SUBJECT, blocks: DONOR_TEMPLATE_BLOCKS });
  }

  // The UKCP renewal demo: a draft, a submitted, a queried and an approved
  // renewal for the cycle being renewed for, each reached through the member's
  // own calls (seed-renewals.ts).
  // Only where UKCP is on: with it off, a member cannot start a renewal.
  const renewals = moduleOn("ukcp") ? await seedRenewalDemo() : { seeded: 0 };
  await seedRegisters();

  const eventRows = await db
    .insert(events)
    .values(EVENTS.map((e) => ({ ...e, format: EVENT_EXTRAS[e.slug]?.format, recordingAvailable: EVENT_EXTRAS[e.slug]?.recordingAvailable })))
    .onConflictDoNothing({ target: events.slug })
    .returning({ id: events.id, slug: events.slug });

  await seedEventPictures();
  await seedEventPeople();
  // The conference's call for proposals: the 2026 questions and three answered
  // forms (docs/conference-proposals.md).
  await seedConferenceCall(seedActor);
  // …and the review screen's states: accepted, declined, undecided, a
  // member's own, and a guest whose address is a member's.
  await seedProposalReview(seedActor);

  const ticketValues = eventRows.flatMap((e) =>
    (EVENT_EXTRAS[e.slug]?.tickets ?? []).map((t, i) => ({
      eventId: e.id,
      label: t.label,
      pricePennies: t.pricePennies,
      eligibility: t.eligibility ?? null,
      audience: t.audience ?? ("public" as const),
      concession: t.concession === true,
      position: i,
    })),
  );
  if (ticketValues.length > 0) await db.insert(eventTicketTypes).values(ticketValues);

  // Recordings on the past webinars, at both levels, with a passcode on a
  // members' one so the locked row has something to withhold. Deliberately NOT
  // all YouTube: the link is a URL and the platform is incidental.
  //
  // Looked up by slug for the same reason the bookings below are: the events
  // insert is onConflictDoNothing, so on a re-seed it returns nothing.
  const RECORDINGS: Record<string, { label: string; url: string; visibility: "members" | "booked" | "public"; accessNote?: string }[]> = {
    "wonder-dread-attunement": [
      { label: "Full session", url: "https://us02web.zoom.us/rec/share/seed-wonder-dread", visibility: "members", accessNote: "Passcode: !w0nder2026" },
    ],
    "heidegger-in-the-consulting-room": [
      { label: "Talk", url: "https://vimeo.com/seed-heidegger-talk", visibility: "members" },
      { label: "Questions", url: "https://vimeo.com/seed-heidegger-qa", visibility: "members", accessNote: "Password: consulting-room" },
    ],
    "on-the-philosophical-mood": [{ label: "Full session", url: "https://www.youtube.com/watch?v=seed-philosophical-mood", visibility: "public" }],
  };
  for (const [slug, recs] of Object.entries(RECORDINGS)) {
    const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev) continue;
    const already = await db.select({ id: eventRecordings.id }).from(eventRecordings).where(eq(eventRecordings.eventId, ev.id)).limit(1);
    if (already.length > 0) continue;
    await db.insert(eventRecordings).values(recs.map((r, i) => ({ eventId: ev.id, label: r.label, url: r.url, visibility: r.visibility, accessNote: r.accessNote ? encryptExtensionSecret(r.accessNote) : null, position: i })));
  }

  // BOOKINGS on two events — one ahead, one behind — because the attendee list
  // (§84) is two screens from one component, and the past one needs bookings of
  // its own: a non-member, a concession, an access need and attendance, so the
  // access band renders, every chip has a count and the certificate action has
  // somebody to issue to. Guarded so re-seeding doesn't pile them up.
  //
  // Looked up by slug, not taken from eventRows: the insert above is
  // onConflictDoNothing, so on a re-seed it returns NOTHING and this block would
  // silently never run.
  //
  // The access-needs strings are the point of the fixture. They are SENTENCES —
  // "Live captions, please. I am hard of hearing." — because that is what the
  // column holds and what the row has to ellipsise; a fixture reading "yes"
  // would let a flag-shaped bug through.
  const BOOKINGS: Record<string, { ticket: string; access?: string; attended?: boolean; cancelled?: boolean; guest?: { name: string; email: string } }[]> = {
    // Upcoming, online: a session to prepare for. Three access needs out of
    // eight, each one an online session can meet.
    [EVENTS[0]!.slug]: [
      { ticket: "Member" },
      { ticket: "Member", access: "Live captions, please. I am hard of hearing." },
      { ticket: "Standard", guest: { name: "Maria Dellow", email: "maria.dellow@example.org" } },
      { ticket: "Member", access: "I use a screen reader. Slides sent beforehand would help." },
      { ticket: "Student / concession" },
      { ticket: "Member" },
      { ticket: "Member", access: "A short break halfway would help. Please email rather than telephone." },
      { ticket: "Member", cancelled: true },
    ],
    // Past: attendance to mark and certificates to issue. Two no-shows, and a
    // guest who came, so a certificate goes to somebody with no account.
    "wonder-dread-attunement": [
      { ticket: "Member", attended: true },
      { ticket: "Member", attended: true },
      { ticket: "Standard", attended: true, guest: { name: "Imogen Pellow", email: "imogen.pellow@example.org" } },
      { ticket: "Member", attended: true, access: "Captions on the recording, please." },
      { ticket: "Student / concession", attended: false },
      { ticket: "Member", attended: false },
    ],
  };

  for (const [slug, bookings] of Object.entries(BOOKINGS)) {
    const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev) continue;
    const already = await db.select({ id: eventTickets.id }).from(eventTickets).where(eq(eventTickets.eventId, ev.id)).limit(1);
    if (already.length > 0) continue;
    // Each seat carries its type's id as well as its label, as a booking does
    // (services/event-ticket-type.ts): the first type by position with the label.
    const typeIdByLabel = new Map<string, string>();
    for (const t of await db.select({ id: eventTicketTypes.id, label: eventTicketTypes.label }).from(eventTicketTypes).where(eq(eventTicketTypes.eventId, ev.id)).orderBy(asc(eventTicketTypes.position), asc(eventTicketTypes.id))) {
      if (!typeIdByLabel.has(t.label)) typeIdByLabel.set(t.label, t.id);
    }
    // People who actually hold a membership. Taken off `memberships` rather than
    // the top of the member list, which is alphabetical and starts with the
    // seeded partner organisations — so an attendee list demoing the Members /
    // Non-members split would show "CEC College (UKCP)" as a member and "NSPC
    // Admissions" as somebody who attended a webinar.
    const bookers = await db
      .select({ id: members.id, first: members.firstName, last: members.lastName, email: members.email })
      .from(members)
      .innerJoin(memberships, eq(memberships.memberId, members.id))
      .orderBy(members.lastName)
      .limit(bookings.length);
    const values = [];
    for (const [i, b] of bookings.entries()) {
      // A non-member booker is a CONTACT, the same thing bookEvent creates
      // (§85) — filed as one rather than left on the 'member' column default,
      // so the Members / Non-members chips split a real population.
      let personId: string | null = null;
      let name: string;
      let email: string;
      if (b.guest) {
        name = b.guest.name;
        email = b.guest.email;
        const [existing] = await db.select({ id: members.id }).from(members).where(eq(members.email, email)).limit(1);
        personId =
          existing?.id ??
          (await db
            .insert(members)
            .values({ email, firstName: name.split(" ")[0]!, lastName: name.split(" ").slice(1).join(" "), marketingOptIn: false, filingState: "contact" })
            .returning({ id: members.id }))[0]!.id;
      } else {
        const m = bookers[i];
        if (!m) continue;
        personId = m.id;
        name = `${m.first} ${m.last}`.trim();
        email = m.email;
      }
      values.push({
        eventId: ev.id,
        memberId: personId,
        attendeeName: name,
        attendeeEmail: email,
        ticketType: b.ticket,
        ticketTypeId: typeIdByLabel.get(b.ticket) ?? null,
        accessNeeds: b.access ?? null,
        // A decided attendance carries a timestamp; the default-on-pass leaves
        // those alone and fills in the rest (services/cpd-certificates.ts).
        attended: b.attended === true,
        attendedAt: b.attended === undefined ? null : new Date(),
        // One cancelled, so the struck-through row and the "N cancelled" count
        // are visible without having to cancel one by hand first.
        cancelledAt: b.cancelled ? new Date("2026-06-02T09:00:00Z") : null,
        cancellationReason: b.cancelled ? "Couldn\u2019t make the date" : null,
      });
    }
    if (values.length > 0) await db.insert(eventTickets).values(values);
  }
  otherPaymentCount += await seedTicketPayments();

    // Only where the journal is on: uploading a galley needs its section.
    const journal = moduleOn("journal") ? await seedJournal() : { issues: 0, articles: 0, galleys: 0, issuePdfs: 0 };

  // Demo email campaigns + a few unsubscribes, so the Emails tab shows a
  // populated log, realistic stats, and suppression. Guarded against re-runs.
  //
  // 🛑 BY A SENT CAMPAIGN, NOT BY ANY CAMPAIGN. The conference's call email is
  // seeded earlier, through the service that schedules it, as a draft; a guard
  // on "any row" would skip the whole log, and every spec that reads a sent
  // campaign would go red.
  let campaignCount = 0;
  const existingCampaigns = await db.select({ id: emailCampaigns.id }).from(emailCampaigns).where(eq(emailCampaigns.status, "sent")).limit(1);
  if (existingCampaigns.length === 0) {
    // The bulk fixture in fixture order, so every run mails the same people.
    // All of it: a send to All members reaches more than the Active members view.
    const pool = FIXTURE.flatMap((f) => {
      const id = memberIdByEmail.get(f.email);
      return id ? [{ id, email: f.email }] : [];
    });
    // Opt ~15 members out so suppression is visible in the audience counts.
    for (const m of pool.slice(0, 15)) {
      await db.update(members).set({ marketingOptIn: false, unsubscribedAt: new Date("2026-05-20T10:00:00Z") }).where(eq(members.id, m.id));
    }
    // `clicks`: how many in ten followed a link, so no two sends show one figure.
    const DEMO = [
      { subject: "Spring conference: early-bird booking now open", segment: "All members", date: "2026-05-12", n: 668, booked: 41, clicks: 2 },
      { subject: `New issue: ${JOURNAL_TITLE} 37.1 is online`, segment: "All members", date: "2026-01-14", n: 664, booked: 0, clicks: 1 },
      { subject: "Supervisors: CPD evening, 14 May", segment: "Supervisors", date: "2026-04-28", n: 88, booked: 12, clicks: 2 },
    ];
    for (const d of DEMO) {
      // 🛑 ONE RECIPIENT ROW PER RECIPIENT. The campaign's stored counts and the
      // stats rolled up from its rows are shown side by side, so they are built
      // from the same rows: the recipient count is the rows, and the booked
      // figure is the clicked rows marked converted.
      let converted = 0;
      const shaped = pool.slice(15, 15 + d.n).map((m, i) => {
        const roll = i % 10;
        const status: "bounced" | "delivered" | "clicked" = roll < 1 ? "bounced" : roll < 10 - d.clicks ? "delivered" : "clicked";
        const convert = status === "clicked" && converted < d.booked;
        if (convert) converted += 1;
        return { m, status, convert };
      });
      const [c] = await db
        .insert(emailCampaigns)
        .values({
          subject: d.subject,
          blocks: [{ type: "text", text: "Demo campaign body." }],
          segment: d.segment,
          status: "sent",
          recipientCount: shaped.length,
          suppressedCount: 15,
          convertedCount: converted,
          sentBy: "Jordan Hale",
          createdAt: new Date(`${d.date}T09:00:00Z`),
          sentAt: new Date(`${d.date}T09:05:00Z`),
        })
        .returning();
      if (!c) continue;
      const rows = shaped.map(({ m, status, convert }) => ({
        campaignId: c.id,
        memberId: m.id,
        email: m.email,
        status,
        sentAt: new Date(`${d.date}T09:05:00Z`),
        clickedAt: status === "clicked" ? new Date(`${d.date}T11:00:00Z`) : null,
        convertedAt: convert ? new Date(`${d.date}T15:00:00Z`) : null,
      }));
      if (rows.length) await db.insert(emailRecipients).values(rows);
      // 🛑 AND the member-side row, which is what a RECORD reads. `emailRecipients`
      // is the campaign's view of who it reached; `memberCommunications` is the
      // member's view of what reached them. Without it every record in dev shows
      // an empty email history, and the history ledger (§82) never shows the
      // Emails chip.
      if (rows.length)
        await db.insert(memberCommunications).values(
          rows.map((r) => ({
            memberId: r.memberId,
            subject: d.subject,
            kind: "broadcast" as const,
            campaignId: c.id,
            // Fixtures, not sends — so no redirect stamp, whatever a developer
            // happens to have EMAIL_REDIRECT_TO or EMAIL_ONLY_TO set to while
            // seeding. The column's default would otherwise mark the whole of
            // dev's email history as diverted (src/db/schema/communications.ts).
            redirectedTo: null,
            sentAt: r.sentAt,
          })),
        );
      campaignCount += 1;
    }
  }

  // ── The committee ──────────────────────────────────────────────────────────
  // The committee itself is not seeded here — migration 0069 ships the real
  // positions and holders, so every database already has them. What it cannot
  // ship is a LINK to a member record: it stores the real names, and dev's
  // members are synthetic fixtures with none of the officers in them. So on a dev
  // database every appointment is display-name-only.
  //
  // That matters because the ExCo badge is derived from a LINKED appointment
  // (services/committee.ts `isOnExco`), so unlinked ones make the badge
  // impossible to see in dev and impossible for an e2e to assert — the facet
  // trap in CLAUDE.md, where a feature with no data correctly renders nothing
  // and takes its own spec down with it.
  //
  // So: point the appointments at fixture members, and leave `displayName`
  // alone. The schema treats it as an override of the linked member's name, so
  // /committee still reads as the real committee while the badge becomes real
  // on a handful of records. Fills nulls only, so it is idempotent and never
  // disturbs a database where the links are genuine, as prod's are.
  //
  // BOTH groups, not just exec, so dev can show a subcommittee holder on their
  // own record — which is precisely the case the member record's Committee row
  // exists to cover.
  const unlinked = await db
    .select({ id: committeeAppointments.id })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .where(isNull(committeeAppointments.memberId));
  // Skip the life members, so a record demonstrating one thing isn't also
  // demonstrating the other — and skip anyone already appointed, or an
  // incremental run starts counting from zero again and hands one person two
  // unrelated posts (a Chair who is also on Bursaries).
  const alreadyLinked = new Set(
    (await db.select({ memberId: committeeAppointments.memberId }).from(committeeAppointments))
      .map((r) => r.memberId)
      .filter((id): id is string => id != null),
  );
  const badgeHolders = inserted.filter((m) => !lifeEmails.has(m.email) && !alreadyLinked.has(m.id));
  let committeeCount = 0;
  for (const [i, appt] of unlinked.entries()) {
    const holder = badgeHolders[i];
    if (!holder) break;
    // Clear the shipped name as well as linking. Migration 0069 stores the REAL
    // committee's names, and leaving one on a fixture member would show a real
    // name over a fabricated record — the display-name override doing exactly
    // what it is for, on data where it makes no sense. Dev gets fixture people
    // holding the real positions: one name per role, and no real person's name
    // attached to a fabricated profile.
    await db.update(committeeAppointments).set({ memberId: holder.id, displayName: null }).where(eq(committeeAppointments.id, appt.id));
    committeeCount += 1;
  }

  // Membership HISTORY. `membership_periods` is written by a nightly reconciler
  // (services/membership-history.ts), never by a hook, so a freshly seeded
  // database would have memberships and zero periods until the job first ran,
  // leaving three things empty: the membership history report, the headcount
  // chart, and `data/memberships.csv` in the portable export — the file the
  // off-ramp asks you to import into another system. Idempotent, so this is
  // safe on a re-seed.
  const periods = await reconcileMembershipPeriods();

  // The Society's own files. The pages themselves arrive as a migration, but a
  // migration cannot carry bytes, so without this the Files screen is empty,
  // the two governance pages list nothing and /sea-dialogues shows six gaps.
  // Idempotent, so a re-seed adds nothing.
  const docs = await importSiteDocuments();
  await ensureJournalFolder();
  const pics = await importSiteImages();
  // The newsletter in the archive search. The 26 real issues are not
  // in git and a worktree's uploads directory starts empty, so this adds one
  // clearly-labelled SAMPLE issue when the folder has no PDF at all — and
  // indexes whatever is actually in the folder, which on a machine somebody has
  // imported to is the real 26.
  const circular = await indexNewsletterArchive();

  // Geocoder answers the suite is allowed to already know — real places, real
  // coordinates, captured by hand from the real services. See
  // seed-geocode-cache.ts for where each number came from and why the e2e suite
  // must not need OpenStreetMap to be in a good mood.
  const geocodes = await seedGeocodeCache();

  // 🛑 EVERY SEEDED MEMBER ENDS UP WITH A POSTAL ADDRESS — bar the five whose
  // address is itself a fixture, named at the foot of this note. The details
  // step requires one, and a register where nobody has one is a register where
  // nobody can finish the wizard.
  //
  // The bulk fixture gets its street line at insert (see `STREETS`); the
  // hand-written LOGIN fixtures are written field by field further up with no
  // address, town, postcode or country — so this fills whatever is still
  // blank, once, at the end. One statement rather than an edit per fixture, so
  // the next fixture cannot be forgotten.
  //
  // 🛑 IT ONLY EVER FILLS A BLANK. The deliberate international records are the
  // reason: Carrickmara in County Clare, St Helier, Nova Scotia and the four
  // "could not be placed" fixtures each exist to exercise a specific placement
  // rule, and overwriting their towns would quietly delete four features' worth
  // of test data. `case when coalesce(col,'')='' then … else col end`, per
  // column, not per row — a member with a town and no postcode keeps the town.
  //
  // 🛑 AND THE POSTCODE IS FILLED ONLY WHERE THERE IS NO TOWN EITHER, i.e. only
  // where this statement is inventing the whole address. Carrickmara in County Clare
  // and Est Harlow, Nova Scotia are placed by their TOWN on purpose, both
  // fixtures for the "addresses that could not be placed" report and the
  // placed-country backfill, and a London postcode would silently relocate them
  // to London. `isPlaceable` is a postcode OR a town, so a member who has a town
  // needs nothing here.
  //
  // 🛑 AND IT SKIPS THE MEMBERS WHOSE ADDRESS *IS* THE FIXTURE, per-ROW, which
  // is the guard the per-COLUMN one above cannot give them. Ines Varga is the
  // case: "nothing to place" means no town AND no postcode, so both guards
  // above would read her blanks as gaps and fill her whole address in, and the
  // report she exists for would show "London, KX4 7HR · Not tried yet" where
  // it should read "Nothing to place". Her four siblings are the same kind of
  // record: each is a placement rule written as a row, and a street line this
  // statement invented is not what the register holds. Derived from the
  // fixture arrays rather than listed again here, so a fifth deliberate address
  // cannot be added without this skipping it too.
  //
  // 🛑 NO BACKTICKS INSIDE THE SQL BELOW. It is a template literal, so one in a
  // `--` comment ends the string and the file stops parsing three lines later
  // with an error that names neither the quote nor the comment.
  const deliberateAddresses = [carrickmaraEmail, ...unplacedSeed.map((u) => String(u.row.email))];
  const filled = await db.execute(sql`
    update members set
      address  = case when coalesce(address, '')  = '' then '14 Hollin Row'  else address  end,
      town     = case when coalesce(town, '')     = '' then 'London'          else town     end,
      -- A POSTCODE ONLY WHERE THERE IS NO TOWN EITHER -- see the note above.
      postcode = case when coalesce(postcode, '') = '' and coalesce(town, '') = '' then 'KX4 7HR' else postcode end,
      country  = case when coalesce(country, '')  = '' then 'United Kingdom'  else country  end
    where (coalesce(address, '') = ''
       or coalesce(town, '') = ''
       or coalesce(country, '') = '')
      and email not in (${sql.join(
        deliberateAddresses.map((e) => sql`${e}`),
        sql`, `,
      )})
    returning id
  `);

  // `returning id` so the count is the rows actually touched rather than zero —
  // an UPDATE without it reports nothing back and the line would always read 0.
  console.log(`Seed: postal address completed for ${filled.length} member(s) that had none.`);

  // A cycle's worth of membership survey answers, with the six facts stamped on
  // them — AFTER the addresses above, because the country and nation stamps read
  // the finished address.
  // The website's menu and footer (seed-website-nav.ts).
  console.log(`Seed: website navigation, ${await seedWebsiteNav(seedActor)}.`);
  console.log(`Seed: website, ${await seedNewsSection(seedActor)}.`);
  console.log(`Seed: news, ${await seedWpNews(seedActor)}.`);

  const survey = await seedMembershipSurvey();

  console.log(
    `Seed: ${tierRows.length} tiers · ${inserted.length} members · ${membershipValues.length} memberships · ${periods.opened} membership periods · ${eventRows.length} events · ${journal.issues} issues / ${journal.articles} articles / ${journal.galleys} galleys / ${journal.issuePdfs} issue PDF · ${donationCount} donations / ${otherPaymentCount} other payments · ${campaignCount} campaigns · ${committeeCount} committee links · ${renewals.seeded} UKCP renewals · ${docs.total} documents / ${pics.total} pictures · ${circular.total} ${NEWSLETTER.name} issue${circular.total === 1 ? "" : "s"} indexed · ${geocodes} geocoder answers cached · ${survey.responses} survey responses (${survey.skipped} skipped)`,
  );
  if (remoteSeed) {
    console.log(`Passwords generated for the logins created by this run (shown once, nowhere else): ${issued.map((l) => `${l.email} / ${l.password}`).join(" · ") || "none, every login already existed"}`);
  } else console.log(
    `Logins (dev only): ${STAFF_LOGINS.map((l) => `${l.role} ${l.email} / ${l.password}`).join(" · ")}${memberRow ? ` · member ${memberRow.email} / ${MEMBER_PW}` : ""}${studentRow ? ` · student ${mailbox("student")} / harbour-student` : ""}${qualifiedRow ? ` · qualified member ${mailbox("qualified")} / harbour-qualified` : ""}${overdueRow ? ` · overdue (past renewal, inside grace) ${mailbox("overdue")} / harbour-overdue` : ""}${abandonedRow ? ` · abandoned checkout ${mailbox("abandoned")} / harbour-abandoned` : ""}${renewAutoRow ? ` · annual round: auto-renewer ${mailbox("renew-auto")} / harbour-renew-auto · finishing student ${mailbox("finishing")} / harbour-finishing · free year ending ${mailbox("freeyear-ending")} / harbour-freeyear-ending · life member ${mailbox("life")} / harbour-life` : ""}${subscribedRow ? ` · auto-renewing, subscription live, nothing due ${mailbox("subscribed")} / harbour-subscribed` : ""}${lapsedRow ? ` · lapsed ${mailbox("lapsed")} / harbour-lapsed` : ""}${archivedRow ? ` · archived (CANNOT sign in — by design) ${mailbox("archived")} / harbour-archived` : ""}`,
  );
}

await main();
process.exit(0);

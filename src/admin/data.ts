// Admin types + UI constants + helpers. Member records come from the API
// (GET /api/members → members service → DB); the `Member` type IS that contract.
// Accreditation + "sees" are the profile facets the admin filters on.

import { landingPath, landsNowhere, OVERVIEW_PATH, peopleHome, roleCan, roleReaches, type Section, type StaffRole, type Who } from "../lib/capabilities.js";
import type { RefundSettled, RefundState } from "../lib/refund-state";
import { type RefundPolicy } from "../lib/event-refund.js";
import { moduleOffPath } from "../lib/modules.js";
import { reportsInNav } from "../lib/reports.js";
import { initialsFromName } from "../lib/avatar.js";
import type { MemberStatus } from "../lib/member-status.js";
import type { MoneyKind } from "../lib/contributions.js";
import type { EventTicketTier } from "../lib/event-tiers.js";
import type { EventPersonRole } from "../lib/event-people.js";
import type { CommitteeTicketScope } from "../lib/event-comp.js";
import type { SendCountdownSeconds } from "../lib/send-countdown.js";
import type { JournalCallDefaults } from "../lib/journal-calls.js";
import type { UkcpRound } from "../lib/registration-cycle.js";
import type { UkcpRenewalsMode } from "../lib/ukcp-renewals.js";
import type { FiveYearView, RenewalKind } from "../lib/reaccreditation.js";
import type { PersonHit } from "../lib/people-lookup.js";

// 🛑 NO TYPE NAMES THE TIERS. A tier is a database row, identified by its SLUG
// and labelled by its own `name`, both arriving on the row from the server (the
// fields on `Member` below, and lib/membership-tiers.ts), so a new tier needs no
// code change.
// Display status — shared with the public side via lib/member-status (deriveStatus
// maps the stored membership row to one of these: active→Active, pending→Pending,
// lapsed|cancelled→Former member).
export type Status = MemberStatus;
export type Accreditation = "UKCP" | "BACP" | "Other";

export interface Member {
  id: string;
  /** What the Society calls them — ONE field (§75). Read this. */
  name: string;
  /** @deprecated The dying pair. `first_name`/`last_name` assumes a shape of
   *  person: it fails mononyms, family-name-first orders, multiple family names,
   *  and anyone whose everyday name is not their legal one. Kept only while the
   *  remaining call sites move over; never add a new read. */
  first: string;
  /** @deprecated The dying pair — read `name`. */
  last: string;
  email: string;
  /** The tier's SLUG — null for a non-member person (attendee/contact). What
   *  the People facet filters on, what a saved view stores, and what the
   *  membership report drills through with. */
  tier: string | null;
  /** The tier's own name ("Student member"). The ONE label — badge, facet,
   *  picker, CSV — read from `membership_tiers`, never mapped from the slug. */
  tierName: string | null;
  /** What the tier costs, in pence, from the row the tiers screen edits. Render
   *  with `tierPrice()` from lib/format (£0 → "Free"). */
  tierPricePennies: number | null;
  status: Status;
  renewal: "Auto" | "Manual";
  renews: string;
  /** `cancel_at` is set — `renews` holds the date the membership ends. */
  ends: boolean;
  joined: string;
  /** Years actually a member, gaps left out; null with no history. */
  memberYears: number | null;
  accreditation: Accreditation;
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  /** Opted in to the "Find a therapist" public listing. */
  directoryOptIn: boolean;
  /** A headshot exists in storage — render it (served via /api/members/<id>/photo) instead of the monogram. */
  hasPhoto?: boolean;
  /** What kind of person they are, derived from real records (services/
   *  people-facets.ts) — mirrors MemberRecord. Event ids they spoke at; years
   *  they donated in; on the committee now; consenting to the newsletter now. */
  spokeAt: string[];
  donatedYears: string[];
  onCommittee: boolean;
  newsletter: boolean;
  /** Sent the welcome: see `MemberRecord.welcome` (lib/people-list.ts). */
  welcome?: { sentAt: string; remindedAt: string[]; setUp: boolean } | null;
  /** The latest start of an attended event of each kind, and UKCP status —
   *  mirrors MemberRecord. Absent where the role's list does not carry them. */
  lastAttended?: Partial<Record<string, string>>;
  ukcpRegistered?: boolean;
  ukcpRenewalOutstanding?: boolean;
  /** The country the member is IN — where their address placed them, else what
   *  they typed; null when neither (services/members-list.ts, `effectiveCountry`).
   *  Facetable, which is what lets the Members-by-country report drill through. */
  country?: string | null;
  /** For a UK member, the nation the postcode service named; null when nothing
   *  said (the rail files that as "No postcode") and outside the UK. */
  nation?: string | null;
  /** A postcode or town that is not on the map — the Country group's "Not
   *  placed" option (services/members-list.ts, `isUnplaced`). */
  unplaced?: boolean;
  /** Phone, town, postcode and practice locations, for the search box only. */
  searchText?: string;
  /** Where the home address placed them, for a place search. */
  point?: { lat: number; lng: number } | null;
  /** Their town, else their postcode district, shown on the row. */
  locality?: string;
  /** The record's FILING state — 'member' | 'archived' | 'contact'.
   *
   *  A DIFFERENT AXIS from `status` above, and the distinction is the whole
   *  point of the Filing facet: "Former member" is derived the moment a
   *  membership lapses, while archived is a filing decision taken two years
   *  later. Somebody who lapsed last week is a former member today and should
   *  not be archived for two years — collapsing them would erase the gap the
   *  auto-archive job exists to fill (design Rev B §33). */
  filingState?: string;
  /** Where a free first year has got to. Resolved by the
   *  service with `freeYearStage` from lib/free-year.ts, so the list, the record
   *  and the review screen cannot answer differently. */
  freeYearStage: string | null;
}

// UKCP renewals are NOT a primary nav item — reviewing renewals is a people
// operation, reached via a link on the People screen (gated to people:write),
// not a top-level tab. Keeps the primary nav uncluttered.
//
// In the bar's order. Settings is last and is not drawn in the row: the shell
// draws it as the cog at the top right (Shell.tsx), shown by the same rule.
export const NAV = ["People", "Website", "Events", "Journal", "Emails", "Reports", "Settings"] as const;
export type NavItem = (typeof NAV)[number];

// Router path per nav item.
export const NAV_PATH: Record<NavItem, string> = {
  People: "/",
  Website: "/website",
  Emails: "/emails",
  Journal: "/journal",
  Events: "/events",
  Reports: "/reports",
  Settings: "/settings",
};

// Each nav item maps to a capability section, so the shell can hide the items a
// role can't reach (see lib/capabilities.ts).
export const NAV_SECTION: Record<NavItem, Section> = {
  People: "people",
  Website: "website",
  Emails: "emails",
  Journal: "journal",
  Events: "events",
  // Reports span sections, so each REPORT carries its own section (lib/reports.ts)
  // and the index only lists what the role can open. The nav item hangs off People
  // because that's the section whose reports every people-reading role can see —
  // superadmin additionally gets Sales, and journal_admin (who could open none of
  // them) correctly gets no Reports nav at all.
  //
  // The payments list (/donations) sits INSIDE Reports: it answers the same
  // kind of question, and splitting "the money" across two top-level sections
  // means checking both to answer one thing.
  Reports: "people",
  Settings: "settings",
};

// Required access level per nav item (default "read").
export const NAV_ACCESS: Partial<Record<NavItem, "read" | "write">> = {};

/** Where People goes for this role (lib/capabilities.ts, beside the landing
 *  it also resolves, which sign-in uses on the server). Null for a role with
 *  no People, such as the Events admin, which reaches a person from its own
 *  events. */
export { peopleHome };

/**
 * Whether the rail shows `item` to this role. Reports has its own rule
 * (`reportsInNav`, lib/reports.ts): it hangs off People (NAV_SECTION), off the
 * money, which lives inside it (/donations), and off any report that names its
 * own capability. So the Treasurer, who reaches no People, still has the item
 * its home is under, and the Conference organiser's is its conference counts.
 */
export function navShows(who: Who, item: NavItem): boolean {
  // A module that is off here has no nav entry (lib/modules.ts).
  if (moduleOffPath(`/admin${NAV_PATH[item]}`)) return false;
  if (item === "People") return peopleHome(who) !== null;
  if (item === "Reports") return reportsInNav(who);
  const level = NAV_ACCESS[item];
  // `roleReaches`, not `roleCan(… "read")`: a Conference organiser reaches PART
  // of Events, and that is still their Events item.
  return level ? roleCan(who, NAV_SECTION[item], level) : roleReaches(who, NAV_SECTION[item]);
}

/** The rail's items for this person, in order. The account page names the
 *  same list as the areas a staff member reaches, so the two cannot differ
 *  (they did: Donations on the page, Reports in the rail). */
export function navItems(who: Who): NavItem[] {
  return NAV.filter((i) => navShows(who, i));
}

/** The nav item whose page the role lands on (`landingPath`). Null would be a
 *  landing no item names, which tests/unit/capabilities.test.ts forbids. */
export function landingItem(who: Who): NavItem | null {
  const path = landingPath(who);
  if (path === peopleHome(who)) return "People";
  // The overview's page is Reports' own.
  if (path === OVERVIEW_PATH) return "Reports";
  return NAV.find((i) => i !== "People" && NAV_PATH[i] === path) ?? null;
}

/**
 * Where People goes for this staff member, the UKCP renewals switch included
 * (lib/ukcp-renewals.ts). The Registration officer's People is the renewals
 * queue; while the switch hides renewals from her it is the UKCP register
 * report, every registrant, each row opening their record, so she keeps People
 * and the registration on each record. Null for a role with no People.
 */
export function peopleHomeFor(me: Pick<Me, "roles" | "ukcpRenewals">): string | null {
  const people = peopleHome(me.roles);
  return people === "/renewals" && !me.ukcpRenewals ? UKCP_REGISTER_PATH : people;
}
const UKCP_REGISTER_PATH = "/reports/ukcp-register";

/** Where sign-in lands this staff member, through `peopleHomeFor`. */
/**
 * Where the admin sends a staff member it refuses `pathname` to: their landing,
 * or null when that is no use, and they leave the admin for their account.
 * No use: its module is off here (lib/modules.ts), or it is the very page
 * refusing them (the newsletter editor's Reports with the Circular
 * off), which would send them round in a loop.
 */
export function refusalHomeFor(me: Pick<Me, "roles" | "ukcpRenewals">, pathname: string): string | null {
  const home = landingPathFor(me);
  const norm = (p: string) => p.replace(/\/+$/, "") || "/";
  if (landsNowhere(me.roles) || moduleOffPath(`/admin${home}`) || norm(home) === norm(pathname)) return null;
  return home;
}

export function landingPathFor(me: Pick<Me, "roles" | "ukcpRenewals">): string {
  const landing = landingPath(me.roles);
  return landing === peopleHome(me.roles) ? (peopleHomeFor(me) ?? landing) : landing;
}

/**
 * Where a person's record goes back to, and what the crumb and the phone's
 * header call it. People for a role whose nav holds it (the list, or the
 * Registration officer's renewals queue). A role without it (the Events admin,
 * the Treasurer) reaches a record from its own section, so the record leads
 * back to the role's home: it is never pointed at a section its nav lacks.
 */
export function recordHome(who: Who): { label: NavItem; path: string } {
  const people = peopleHome(who);
  if (people !== null) return { label: "People", path: people };
  return { label: landingItem(who) ?? "People", path: landingPath(who) };
}

/** An event somebody on the People list spoke at — the Spoke at facet's
 *  vocabulary, in the People payload beside the tiers. Mirrors `SpokeAtEvent`
 *  in services/people-facets.ts. */
export type SpokeAtEvent = { id: string; title: string; startsAt: string };

/** One row of the Payments money list. Mirrors `ContributionRow` in
 *  services/donations.ts — this bundle cannot import services (see the note at
 *  the top of src/admin/CLAUDE.md), so the pair is hand-kept and the SHARED
 *  VOCABULARY they both derive from (labels, kinds, the money rule) lives in
 *  client-safe src/lib/contributions.ts rather than in either copy. */
export interface AdminContribution {
  id: string;
  date: string;
  ts: string;
  amount: string;
  amountPennies: number;
  /** What was given back, or null. The filter-aware total needs it: the money
   *  rule is net of refunds, not "sum of succeeded". */
  refundedPennies: number | null;
  type: string;
  typeLabel: string;
  kind: MoneyKind | null;
  donor: string;
  email: string | null;
  /** The person record the payment belongs to, a guest's included. */
  memberId: string | null;
  /** A member when they paid, or a membership payment. "Member" on screen. */
  paidAsMember: boolean;
  /** The event an event ticket was for; null for anything else. */
  event: { id: string; title: string } | null;
  /** Null for anything that is not a donation — a fund is a property of a gift. */
  fund: string | null;
  status: string;
  /** A refund owed, failed or unconfirmed, else null. */
  refund: RefundState | null;
  /** What staff marked settled by hand, if they have. */
  settled: RefundSettled | null;
  giftAid: boolean;
}

export interface AdminContributionDetail extends AdminContribution {
  stripePaymentIntentId: string | null;
  message: string | null;
  /** What the refund note is about, in pennies; null with no note. */
  refundOutstandingPennies: number | null;
  /** In a few words, why it is waiting, where Harbour knows. */
  refundWhy: string | null;
  /** The note never recorded its figure, so staff may say it. */
  refundAmountEditable: boolean;
  /** What Stripe has refunded beyond what the payment had left, if anything. */
  refundExcessPennies: number | null;
  /** The Gift Aid declaration as declared (services/gift-aid.ts
   *  `declarationOn`): null without one, or for a role that does not read money. */
  declaration: {
    declaredAt: string;
    name: string;
    address: string;
    postcode: string | null;
    wording: string;
    /** The day the claim covering it was filed ("2026-10-07"), and HMRC's
     *  reference for that claim; null until it is in one. */
    claimFiledOn: string | null;
    claimReference: string | null;
  } | null;
}

export interface SettingsView {
  society: { name: string; charityNo: string; address: string; email: string };
  /** The charity's HMRC Gift Aid reference. Empty = not configured, and then no
   *  donation form collects a declaration and Reports show nothing claimed. */
  giftAid: { hmrcReference: string };
  journal: {
    defaultAccess: string;
    articlePricePennies: number | null;
    issuePricePennies: number | null;
    /** What a NEW issue's calls for contributions start as. Readable here so
     *  the mirror matches services/settings.ts, but NOT written through
     *  /api/settings — `setJournalCallDefaults` owns it, because this is a
     *  journal admin's to change and Settings is superadmin. The screen uses
     *  /api/journal/call-defaults. Vocabulary in client-safe
     *  lib/journal-calls.ts, imported by both sides. The timeline itself lives
     *  on each ISSUE, not here. */
    callDefaults: JournalCallDefaults;
  };
  /** `fromLocal` is the mailbox name; the domain is fixed (ORG_DOMAIN). `fromEmail`
   *  is the assembled address, read-only from the client's point of view. */
  email: {
    fromName: string;
    fromLocal: string;
    fromEmail: string;
    /** 🛑 The undo window on a live bulk send, in seconds — one of 0, 10, 30,
     *  60, from client-safe lib/send-countdown.ts. **0 is "off"**, and off
     *  means a live send cannot be stopped at all. Governs a send a HUMAN just
     *  pressed. */
    bulkSendCountdownSeconds: SendCountdownSeconds;
  };
  /** Records and retention. Nothing destructive lives in Settings (design
   *  Rev B §24). */
  records: { autoArchiveAfterMonths: number; retentionYears: number };
  /** Keep in step with SettingsView in services/settings.ts — the admin bundle
   *  can't import services, so this is a hand-maintained mirror (CLAUDE.md). */
  membership: { ukcpRegistrationFeePennies: number | null; ukcpReaccreditationFeePennies: number | null; equalitySurveyEnabled: boolean };
  ukcpRenewals: { mode: UkcpRenewalsMode; testers: string[] };
  events: {
    /** Which events the committee's free ticket applies to. The vocabulary is
     *  in client-safe lib/event-comp.ts, imported by both sides — never
     *  hand-copied, because a further spelling of these strings is the drift
     *  that rule exists to stop. */
    committeeTicketScope: CommitteeTicketScope;
  };
}

// The signed-in staff member, passed from the server (the /admin page resolves
// it from the session) into the island. Shown in the top-right menu + profile.
export interface Me {
  name: string;
  initials: string;
  email: string;
  /** Their roles' labels, joined. */
  role: string;
  /** Every staff role they hold, whose sum is what the screens may show. */
  roles: StaffRole[];
  /** Whether the UKCP renewals switch shows them the renewal feature
   *  (lib/ukcp-renewals.ts); their roles still decide what of it they reach. */
  ukcpRenewals: boolean;
}

// Admin list contracts — mirror the service return shapes (events/journal
// services → GET /api/events, /api/journal → these views).
export interface AdminEvent {
  id: string;
  slug: string;
  title: string;
  category: string;
  date: string;
  ts: string;
  endsAt: string | null;
  location: string;
  description: string;
  price: string;
  capacity: number | null;
  /** Tickets held, cancellations excluded. Shown AGAINST capacity, never alone:
      "12" tells an organiser nothing, "12 / 40" tells them everything. */
  booked: number;
  published: boolean;
  status: "Upcoming" | "Past";
}

// Event category → label lives in lib/format (shared with the public event pages).
export { EVENT_CATEGORY_LABEL as CATEGORY_LABEL } from "../lib/format.js";

// 🛑 NOT A COPY OF THE TIER FIELDS. The one declaration lives in client-safe
// `lib/event-tiers.ts`, so the island and the services import the same type
// rather than keeping copies in step by hand (CLAUDE.md: shared vocabulary
// lives in `src/lib/`). The name stays `TicketTier` because that is what every
// call site says.
export type TicketTier = EventTicketTier;

export interface EventLink {
  text: string;
  url: string;
}

export interface EventAttachment {
  key: string;
  name: string;
  mime: string;
  size: number;
}

/** A MEMBER linked to an event by role. The role vocabulary is client-safe, in
 *  lib/event-people.ts, so the picker and the public page read one list. */
export interface EventPersonLink {
  memberId: string;
  name: string;
  role: EventPersonRole;
}

/** A guest speaker: billed on the event with their own biography and
 *  headshot. `imageId` is a picture in the one file library, or null — see
 *  db/schema/events.ts. */
export interface EventSpeaker {
  name: string;
  bio: string;
  imageId: string | null;
  /** Required on every guest speaker of an upcoming event; only a past event
   *  may hold one without (lib/event-speakers.ts). Never shown publicly. */
  email?: string;
  /** Their person record, made or matched from the email when the event is
   *  saved (services/events.ts, `saveGuestSpeakers`). Absent without an email.
   *  The save ignores it: the person is the address's. */
  personId?: string;
}

/** One linked speaker or host as the editor's card holds them. */
export type EventPersonCard = {
  memberId: string;
  recordName: string;
  shownName: string;
  bio: string;
  photoUrl: string | null;
  initials: string;
  /** Their profile photo, offered as a choice only when there is one. */
  profilePhotoUrl: string | null;
  photoSource: "initials" | "profile" | "upload";
  /** Who confirmed permission for the profile photo, and when (ISO). */
  permissionBy: string | null;
  permissionAt: string | null;
  /** A photo choice made in the editor and not yet saved: applied once the
   *  Details save has put the person on the event (EventDetail's saveDetails).
   *  Never sent in the event PATCH. */
  pendingPhoto?: PendingPhoto;
  /** Their headshot from a past event as a guest speaker, offered as the
   *  pending upload when they are picked (services/event-people.ts). */
  guestPhotoUrl?: string;
  /** Client-only: this card was read from the person's record after they were
   *  picked, so its `bio` is theirs and safe to send back. */
  loaded?: true;
};

/** What Save will do to a person's speaker photo. `previewUrl` is a local
 *  object URL of the cropped upload. */
export type PendingPhoto = { kind: "initials" } | { kind: "profile" } | { kind: "upload"; blob: Blob; previewUrl: string };

export interface AdminEventFull {
  id: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  startsAtLocal: string;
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
  /** This event invites an optional donation. */
  donationsEnabled: boolean;
  /** What a booker gets back if they cancel their own place (lib/event-refund). */
  refundPolicy: RefundPolicy;
  /** The Society supplies the food; booking asks for dietary notes
   *  (lib/dietary.ts). */
  catered: boolean;
  asksDietary: boolean;
  /** Is Zoom configured for this installation, and does this event have a meeting?
   *  The "Online meeting link" field means different things either way. */
  zoomLive: boolean;
  zoomMeetingId: string | null;
  /** Live places holding their own Zoom link, while a platform change would
   *  still delete the meeting; 0 otherwise (services/events.ts). */
  zoomLinkHolders: number;
  /** Which platform an online event runs on (lib/event-platforms). */
  onlinePlatform: string | null;
  /** Everyone who organises it, in order: name, email and member or not
   *  (services/events.ts). An enquiry from the event page reaches all of them. */
  organisers: PersonHit[];
  /** Each linked speaker and host as this event bills them. */
  personCards: EventPersonCard[];
  cpdHours: number | null;
  cpdActivityType: number | null;
  published: boolean;
  /** Called off — distinct from unpublished (the attendees were told). */
  cancelled: boolean;
  cancellationReason: string | null;
  status: "Upcoming" | "Past";
  tiers: TicketTier[];
  links: EventLink[];
  attachments: EventAttachment[];
  /** The promotional picture, by id. Raw, not resolved: the editor loads the
   *  picture library for its picker anyway. */
  imageId: string | null;
  speakers: EventSpeaker[];
  /** Members linked to this event, in the order the page lists them. The
   *  `speakers` above are the guests, billed on the event itself. */
  people: EventPersonLink[];
  /** The call for proposals' form, or null (docs/conference-proposals.md). */
  proposalsFormId: string | null;
  /** The call's last day ("2027-03-01"), or null: not open. */
  proposalsCloseOn: string | null;
}

// Full member record, notes, duplicates + role constants — the admin member-API
// contract, shared with the members service. Canonical copies live in
// lib/member-admin.ts.
export { ROLE_LABEL } from "../lib/member-admin.js";
export type { AdminMemberFull, DuplicateGroup, DuplicateMember, MemberNote, MemberRole } from "../lib/member-admin.js";

// Member option lists shared with the public side. The canonical lists live in
// lib/member-options; re-exported for the admin's importers (ListingFields).
export {
  SETTING_OPTIONS,
  CLIENT_TYPE_OPTIONS,
  WORK_TYPE_OPTIONS,
  ACCREDITATIONS,
  // The accreditation picker's two shared decisions: what the blank option is
  // called, and which option a stored value pre-selects. Shared so ListingFields
  // and MemberDetail cannot disagree (an EMPTY accreditation is not "Other").
  ACCREDITATION_NONE_LABEL,
  accreditationChoice,
  practiceModeLabel,
  LANGUAGES,
} from "../lib/member-options.js";
// The listing fields' own names, as the office says them (about the member,
// not to them). Re-exported so the admin record and editor do not invent their own.
export { STAFF_LISTING_FIELD_LABELS } from "../lib/directory-fields.js";
// The tier vocabulary: the shape the People fetch and /api/membership-tiers both
// serve, and the helpers that label and order a slug. Re-exported for the
// admin's importers so nothing in this bundle keeps a private copy of the tiers.
export { commonestJoinableTier, tierNameForSlug, tierOptionForSlug, tierRankForSlug, type MembershipTierOption } from "../lib/membership-tiers.js";
// Country-of-residence options (the wide list) — for any admin country control. Distinct from membership type (the billing tier).
export { COUNTRIES } from "../lib/countries.js";
// Tier pickers take the live list, never a hand-written copy of the tiers:
// `useTiers()` (admin/useTiers.ts) for a screen that stands alone, or the
// `tiers` the People fetch already returned.

// CPD activity types (A1–4 / B5–8) for the event CPD picker — canonical list in
// lib/cpd.ts, the same prefixed labels the member renewal form renders.
export { CPD_TYPE_OPTIONS } from "../lib/cpd.js";

// A member's annual UKCP registration renewal (GET /api/members/:id/accreditation).
// Mirrors the service's AccreditationView (see services/accreditation.ts).
export interface CpdEntryView {
  id: string;
  type: number;
  category: "A" | "B";
  label: string;
  date: string | null;
  hours: number;
  description: string | null;
  evidence: string | null;
  /** An attached evidence file (download via url), or null. */
  evidenceFile: { name: string; url: string; mime: string | null } | null;
  /** Auto-credited from an attended event of the organisation's (attendance is the evidence). */
  eventSourced: boolean;
}
export interface SupervisionView {
  id: string;
  setting: string;
  settingLabel: string;
  supervisorName: string;
  supervisorEmail: string | null;
  supervisorPhone: string | null;
  fromDate: string | null;
  toDate: string | null;
  totalHours: number;
  frequency: string;
  frequencyLabel: string;
  confirmed: boolean;
  confirmedAt: string | null;
  hasToken: boolean;
  /** The request's email went (a link alone is not a sent request). */
  requestSent: boolean;
  confirmedVia: "reply" | "letter" | null;
  confirmationFile: { name: string; url: string } | null;
  /** The member who confirmed from the emailed link, when the address was theirs. */
  confirmedBy: { id: string; name: string } | null;
}
// A supervision confirmation a member gave: one sign-off of another member's
// hours (GET /api/members/:id/supervision-confirmations). Mirrors the service's
// SupervisionConfirmationGiven.
export interface SupervisionConfirmationGiven {
  arrangementId: string;
  /** The member whose hours were confirmed. */
  memberId: string;
  memberName: string;
  year: number;
  periodLabel: string;
  totalHours: number;
  fromDate: string | null;
  toDate: string | null;
  confirmedAt: string;
}
export interface AccreditationView {
  id: string;
  year: number;
  /** The UKCP round the year belongs to, which sets its dates. */
  round: UkcpRound;
  /** Annual, or the five-year re-accreditation. */
  kind: RenewalKind;
  periodLabel: string;
  status: string;
  ukcp: { firstRegistered: string | null; otherColleges: string | null };
  insurance: { provider: string | null; policyNo: string | null; expiry: string | null; evidenceFile: { name: string; url: string } | null };
  clientHours: {
    privateClient: number;
    privateSupervisionProvided: number;
    privateSupervisionPeer: number;
    institutionName: string | null;
    institutionRole: string | null;
    institutionalClient: number;
  };
  cpd: CpdEntryView[];
  cpdTotals: { categoryA: number; categoryB: number; combined: number; minAnnual: number; meetsAnnual: boolean; fiveYear: number; minFiveYear: number; fiveYearCycles: number };
  supervision: SupervisionView[];
  declarations: { key: string; label: string; answer: boolean | null; detail: string | null }[];
  declarationSignedAt: string | null;
  fee: { amountPennies: number; paid: boolean; paidAt: string | null };
  reviews: { id: string; decision: string; note: string | null; officer: string | null; when: string }[];
  /** Officer additions — private notes + member-visible files (read-only to the member). */
  adminItems: AdminItemView[];
  /** Derived readiness checklist (required items + status) — see services/accreditation.ts. */
  checklist: { key: string; label: string; status: "met" | "unmet"; detail: string }[];
  /** The five-year re-accreditation's own parts; null on an annual renewal. */
  fiveYear: FiveYearView | null;
}

export interface AdminItemView {
  id: string;
  visibleToMember: boolean;
  body: string;
  file: { name: string; url: string } | null;
  officer: string | null;
  when: string;
}

// One renewal in the Registration Officer's review queue (GET
// /api/accreditation/queue). Mirrors the service's ReviewQueueItem.
export interface ReviewQueueItem {
  id: string;
  memberId: string;
  memberName: string;
  year: number;
  period: string;
  kind: RenewalKind;
  status: string;
  submittedAt: string | null;
  complete: boolean;
  outstanding: string[];
  insurance: { provider: string | null; expiry: string | null; hasCertificate: boolean };
  clientHours: number;
  cpd: { combined: number; categoryA: number; categoryB: number; activities: number; meets: boolean };
  supervision: { confirmed: number; total: number };
  disclosures: { label: string; detail: string | null }[];
  fee: { paid: boolean; amountPennies: number };
}

// Per-year accreditation/CPD history on the member record (GET
// /api/members/:id/cpd-history). Mirrors the service's CpdYearSummary.
export interface CpdYearSummary {
  id: string;
  year: number;
  periodLabel: string;
  status: string;
  cpdHours: number;
  cpdMin: number;
  meetsAnnual: boolean;
  evidencedHours: number;
  feePaid: boolean;
  decision: string | null;
  decisionAt: string | null;
}

// Email campaigns (GET /api/campaigns, /api/campaigns/:id) — the marketing log.
// Mirror the campaigns service contracts (CampaignSummary / CampaignView).
export interface AdminCampaign {
  id: string;
  subject: string;
  segment: string;
  status: string;
  recipientCount: number;
  suppressedCount: number;
  sent: number;
  clicked: number;
  booked: number;
  sentBy: string | null;
  sentAt: string | null;
  scheduledAt: string | null;
  createdAt: string;
}
/** Delivery only, never clicks (decision 7): `CampaignRecipientRow` in
 *  services/campaigns.ts. */
export interface CampaignRecipient {
  id: string;
  memberId: string | null;
  name: string | null;
  email: string;
  status: string;
}
export interface AdminCampaignDetail extends AdminCampaign {
  messageText: string;
  recipients: CampaignRecipient[];
}

export interface AdminArticle {
  id: string;
  slug: string;
  title: string;
  byline: string;
  issueRef: string;
  access: "open" | "paywall";
  doi: string | null;
  published: string;
}

export interface AdminIssue {
  id: string;
  slug: string;
  volume: number | null;
  number: number | null;
  title: string;
  published: string;
  articleCount: number;
}

export interface IssueArticle {
  id: string;
  title: string;
  doi: string | null;
  doiStatus: string | null;
  access: "open" | "paywall";
  /** Editorial section title, null when the article is not filed under one. */
  section: string | null;
}
export interface AdminIssueFull {
  id: string;
  slug: string;
  volume: number | null;
  number: number | null;
  title: string;
  editors: string;
  publishedDate: string;
  /** When copy closes for this issue (YYYY-MM-DD), or "" for not decided.
   *  Setting it is what creates the issue's calls for contributions. */
  submissionsCloseDate: string;
  /** The issue's own Crossref DOI, minted and deposited when the issue is published. */
  doi: string | null;
  doiStatus: string | null;
  doiError: string | null;
  /** Came from OJS, which mints its own issue DOI. A blank `doi` then means
   *  "not backfilled yet", not "none exists". */
  doiMintedInOjs: boolean;
  articles: IssueArticle[];
}

export interface AdminAuthor {
  id: string;
  name: string;
  affiliation: string | null;
}

/** An author as the register lists them. A superset of `AdminAuthor`, because
 *  the article editor's picker and this screen read one response. */
export interface AdminAuthorRow extends AdminAuthor {
  orcid: string | null;
  memberId: string | null;
  memberName: string | null;
  /** The identity key an importer looks this author up under. */
  sourceRef: string | null;
  articleCount: number;
  /** Old keys that now resolve here, left by a rename or a merge. */
  aliasCount: number;
}

export interface AuthorArticle {
  id: string;
  title: string;
  issueRef: string;
  published: string | null;
}

export interface AdminAuthorFull extends AdminAuthorRow {
  articles: AuthorArticle[];
  aliases: { sourceRef: string; name: string }[];
  /** The other names their articles were printed under. */
  printedNames: string[];
}

export interface AuthorMergePlan {
  from: { id: string; name: string; sourceRef: string | null };
  into: { id: string; name: string };
  articles: (AuthorArticle & { alreadyOnSurvivor: boolean })[];
  adopts: string[];
}

export interface AdminSection {
  id: string;
  title: string;
  position: number;
}

export interface AdminReference {
  id: string;
  /** As the public page shows it, escaped (lib/journal-references.ts). */
  html: string;
  text: string;
  doi: string | null;
  kind: string | null;
}

export interface AdminArticleFull {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  abstract: string | null;
  bodyHtml: string | null;
  doi: string | null;
  doiStatus: "assigned" | "submitted" | "registered" | "error" | "stale" | null;
  doiError: string | null;
  access: "open" | "paywall";
  publishedDate: string;
  issueId: string | null;
  issueRef: string;
  sectionId: string | null;
  reviewedWorkTitle: string | null;
  reviewedWorkAuthors: string | null;
  reviewedWorkPublisher: string | null;
  reviewedWorkYear: number | null;
  reviewedWorkIsbn: string | null;
  firstPage: number | null;
  lastPage: number | null;
  references: AdminReference[];
  hasPdf: boolean;
  galleys: {
    id: string;
    format: "pdf" | "jats" | "html";
    mime: string;
    label: string | null;
    sizeBytes: number | null;
    /** Derived from the PDF, or put there by the office overriding it. */
    provenance: "generated" | "uploaded";
    provenanceAt: string | null;
  }[];
  /** `printedName`: the name this byline was printed under, when it is not
   *  the author's current name. */
  authors: { id: string; name: string; printedName: string | null }[];
}

export const initials = (m: Member): string => initialsFromName(m.name);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];

/** Parse a "DD Mon YYYY" string to a sortable timestamp. */
export function parseDate(s: string): number {
  const [d, mon, y] = s.split(" ");
  const mi = MONTHS.indexOf(mon ?? "");
  return new Date(Number(y), mi < 0 ? 0 : mi, Number(d)).getTime();
}

/**
 * "Member for": the years actually a member, gaps left out (`memberYears`, from
 * the same history as the account page). Empty when there is none, so the
 * caller's `|| "—"` fallback does its job: a partner organisation, an event
 * attendee or a plain contact has no tenure, and a confident number there gets
 * quoted rather than questioned.
 */
export function tenure(years: number | null | undefined): string {
  if (years == null || years < 0) return "";
  if (years === 0) return "this year";
  if (years === 1) return "1 year";
  return `${years} years`;
}

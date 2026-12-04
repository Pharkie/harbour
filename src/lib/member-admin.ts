// The admin member-record API contract: shared vocabulary between the members
// service (which builds these shapes) and the admin island (which consumes them
// over /api/members/*). Pure and client-safe (docs/conventions.md, "Shared
// vocabulary lives in client-safe `lib/`").

import type { MembershipEntry, RegisteredEntry } from "./member-options.js";
import type { ErasureArchiveOutlook } from "./erasure.js";
import { can, grantOf, ROLE_LABELS, STAFF_ROLES, type Capability, type StaffRole, type Who } from "./capabilities.js";
import { londonDayKey, shiftDayKey } from "./format.js";
import type { UkcpRound } from "./registration-cycle.js";
import type { WebsiteCheckView } from "./website-check.js";

// Roles come from the capability table (one source of truth). Assignable roles =
// non-staff member + every staff role, in that order for the role-edit menu.
export type MemberRole = StaffRole | "member";
export const MEMBER_ROLES: MemberRole[] = ["member", ...STAFF_ROLES];
export const ROLE_LABEL: Record<MemberRole, string> = ROLE_LABELS;

/** Full member (profile + membership) for the editable admin member record. */
export type AdminMemberFull = {
  id: string;
  /** Their top role, or `member`. */
  role: MemberRole;
  /** Every staff role they hold; none for a member. */
  roles: StaffRole[];
  /** Public directory URL slug (/find-a-therapist/<slug>); "" if never set. */
  slug: string;
  /** What the Society calls them — ONE field (§75). Read this. */
  name: string;
  /** The legal name, used only where a form requires it: Gift Aid, HMRC, UKCP.
   *  "" when it is the same as `name`, which is most members — and the record
   *  shows the row ONLY when it differs (§82). */
  legalName: string;
  /** Free text, from the member. "" is normal and is never rendered (§67). */
  pronouns: string;
  /** Their choice to show it in their directory listing (§77). Default off. */
  pronounsPublic: boolean;
  /** Private free text the office acts on when writing, and the attendee list
   *  reads when they book (§82). */
  accessNeeds: string;
  /** Member or not: a live membership now, and not archived. The "member or
   *  not" of the agreed matrix's first row, which every role that may read a
   *  person gets; the membership itself is `displayStatus` and its neighbours.
   *  The same answer as the lookup's `member` (services/membership-check.ts). */
  member: boolean;
  /** @deprecated The dying pair — read `name`, never these. */
  first: string;
  /** @deprecated The dying pair — read `name`. */
  last: string;
  email: string;
  accreditation: string;
  /** Find a Therapist's "Registered with", UKCP's number (`ukcp_number`) on
   *  its UKCP row, so the Listing screen saves it back as one list. */
  registeredWith: RegisteredEntry[];
  memberOf: MembershipEntry[];
  town: string;
  bio: string;
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  /** Public directory extras (shown on the listing). */
  tradingName: string;
  website: string;
  /** The monthly reachability check on each listed address — what it found and
   *  when. Empty until the job has run over this member (see
   *  services/website-check.ts); the field simply shows no line when it is. */
  websiteChecks: WebsiteCheckView[];
  languages: string;
  /** Private contact details (registration record, not the public directory). */
  phone: string;
  address: string;
  addressLine2: string;
  /** Their own postcode — private, and what places them on the directory map when
   *  their own address is published (see lib/work-locations.ts). */
  postcode: string;
  /** Residence country — part of the home address, and what disambiguates a
   *  town when there is no postcode to place them by. What the member (or the
   *  office) TYPED; editable. */
  country: string;
  /** Where the address PLACED them, as the geocoder said — null when nothing
   *  placed. Read-only: the record shows it as "Ireland (from the address)"
   *  beside the typed country, and a wrong one is fixed by fixing the address
   *  (lib/placed-country.ts). */
  placedCountry: string | null;
  /** For a placed UK address, the nation the provider named; null elsewhere. */
  placedNation: string | null;
  /** Why a postcode or town is NOT on the map, in the words of the "Addresses
   *  that could not be placed" report (`unplacedReason`, lib/placed-country.ts);
   *  null when placed, and when there is nothing to place by. */
  unplacedReason: string | null;
  /** Where the home address placed them (`members.latitude`/`longitude`), for
   *  the record's map dialog; null when nothing placed. The address's own
   *  permission, since it is the address to within a postcode. */
  placedAt: { lat: number; lon: number } | null;
  workEmail: string;
  /** Institution affiliations (ids): where they trained / are currently affiliated. */
  trainedInstitutionIds: string[];
  currentInstitutionIds: string[];
  directoryOptIn: boolean;
  /** Whether their TIER carries a Find a therapist listing at all:
   *  `membership_tiers.directory_listing_included`, resolved on the server by
   *  `mayListInDirectory` (services/directory-eligibility.ts). False for a
   *  student, and then the record offers no listing button and states why.
   *
   *  🛑 Not derived from `tierSlug` in the island: the rule is a column on the
   *  tier, so a new rate carries it without any code change. */
  directoryListingAllowed: boolean;
  /** Holds Society-administered UKCP registration — gates the annual renewal self-service. */
  ukcpRegistered: boolean;
  /** THE UKCP REGISTER, set by the Registration Officer from UKCP's records:
   *  the day they first registered with UKCP ("2019-06-12"), null until it is
   *  loaded, and their round. The five-year years are computed from the two in
   *  the island (lib/registration-cycle.ts). */
  ukcpFirstRegistered: string | null;
  ukcpRound: UkcpRound;
  tierSlug: string | null;
  /** A staff tier change waiting for the renewal date ("Moves to UK member on
   *  12 March 2027"), or null. Resolved on the server with the date. */
  pendingTier: { name: string; on: string } | null;
  storedStatus: string | null; // membership enum: pending|active|lapsed|cancelled
  /**
   * The status STAFF READ, resolved on the server.
   *
   * 🛑 NOT `deriveStatus(storedStatus)` IN THE ISLAND: a `cancelled` membership
   * paid through to a future date is a member, so the label depends on
   * `cancel_at` / `current_period_end` and the time. Neither date is in this
   * payload, so it is computed where the real `Date`s are.
   *
   * With no membership it is the People list's "Event attendee" or "Non-member"
   * (`derivePersonStatus`). Null only for a role that may not read it.
   */
  displayStatus: string | null;
  /** `cancel_at` is set — `renewalDate` is when the membership ends, not when
   *  it renews. Same reasoning as `displayStatus`: the island never sees the
   *  dates, so the fact crosses pre-computed. */
  ends: boolean;
  /** Stripe will charge this membership again (`stripeCollects` in
   *  lib/member-status.ts), so the status picker offers no ending and says
   *  where it is done. Pre-computed for `ends`'s reason. */
  stripeCollects: boolean;
  /**
   * This year's renewal stalled because the member's bank wants them to confirm
   * it: 3D Secure, off-session (`invoice.payment_action_required`).
   *
   * 🛑 The office must see the state the member does: without this the row reads
   * "Renews · <date> · auto-renewing" for a renewal already attempted and
   * waiting, and no payment row exists to explain it.
   *
   * A boolean, not the URL: the member's email and account card carry the link,
   * and staff cannot authenticate somebody else's card.
   */
  renewalNeedsConfirmation: boolean;
  /**
   * A free first year the office has not decided yet.
   *
   * Resolved on the server for `displayStatus`'s reason: the stage is three
   * columns across two tables, and an island that re-derived it would be a
   * second implementation of `freeYearStage`. `"awaiting_verification"` is
   * carried too, so the record can say whether the office or the applicant is
   * holding it up.
   */
  freeYearStage: "awaiting_verification" | "awaiting_approval" | "granted" | "declined" | null;
  /** The three answers the applicant gave: the course, where it is, and the
   *  registry address that makes it checkable. Null unless there is an
   *  application; they are what is judged. */
  freeYearCourse: string | null;
  freeYearInstitution: string | null;
  freeYearRegistryEmail: string | null;
  /** What the office said back, if it declined. The applicant was emailed this
   *  verbatim, so the record has to show the same words — staff answering the
   *  phone about it must not have to guess at what was sent. */
  freeYearDeclinedReason: string | null;
  renewalDate: string; // yyyy-mm-dd
  joined: string;
  /** Years actually a member, gaps left out (the account's own figure); null with no history. */
  memberYears: number | null;
  /** A headshot exists in storage (GET/POST/DELETE /api/members/<id>/photo). */
  hasPhoto: boolean;
  /** The record's FILING state: 'member' | 'archived' | 'contact'. A different
   *  axis from membership status: "former" is derived the moment a membership
   *  lapses, archived is a filing decision taken much later (design Rev B §33).
   *  Shown in the record HEADER, never as a second chip beside the membership
   *  one, because two chips side by side read as a hierarchy between two
   *  unrelated facts. */
  filingState: string;
  /** What logging an erasure request would do to this record, resolved on the
   *  server (`erasureArchiveOutlook`), so the dialog and a key's hold say the
   *  same. */
  erasureArchive: ErasureArchiveOutlook;
  /**
   * When the sign-in password was last set, formatted; "" when nothing recorded it.
   *
   * 🛑 Derived from the audit log, and it has to be: `auth_credentials` carries
   * `createdAt` only, and a reset UPDATEs the hash in place, so that column is
   * when the credential was FIRST made. The latest `auth.password_set` row is the
   * last change.
   *
   * "" is information, not a gap to fill: a member with no such row has no
   * record of a change, and the record says so rather than falling back to a
   * date that means something else.
   */
  passwordChangedAt: string;
  /** When two-factor was CONFIRMED, formatted; "" when it is not set up. Enrolment
   *  begun but never proven reads as not set up, which is what it is —
   *  `member_two_factor.confirmedAt` is the flag, not the row's existence. */
  twoFactorSince: string;
  /** The "AI access" tick: a superadmin has let this member of staff make API
   *  keys (services/api-keys.ts). Always false for a member with no role. */
  aiAccess: boolean;
  /** Committee positions held, exec AND subcommittee, so a Journal or Bursaries
   *  member is visible on their own record too. DERIVED from the committee record
   *  (services/committee.ts `committeePositionsFor`), never stored here.
   *
   *  A list, not an `onExco` flag: ExCo is "holds one of these in the exec
   *  group", and a flag beside the fact is how the two come apart. Read-only:
   *  the committee page edits appointments. */
  committee: { title: string; grouping: string }[];
};

/** A staff note on the member record (people:write only). */
export type MemberNote = { id: string; author: string | null; body: string; when: string };

/** A likely-duplicate member row + the grouping reason (see services/member-merge.ts).
 *  `membership` is the words for the membership that speaks for the record: a
 *  tier, "Pending", "Former member" or "No membership". */
export type DuplicateMember = { id: string; name: string; first: string; last: string; email: string; joined: string; updatedAt: string; archived: boolean; accreditation: string; town: string; membership: string };
/** `suggestedKeepId`: the record picked by default and tagged Most recent, or null when the office must choose (`lib/duplicate-keep.ts`). */
export type DuplicateGroup = { reason: "email" | "name" | "both"; suggestedKeepId: string | null; members: DuplicateMember[] };

/**
 * WHICH ROW OF THE MATRIX EACH FIELD OF THE RECORD BELONGS TO
 * (docs/staff-permissions.md §2.5).
 *
 * `getMemberForAdmin` sends a field only when the reader's role may read its
 * capability, so a field a role may not read is ABSENT from the JSON, not
 * blanked. `satisfies` makes a new field of `AdminMemberFull` a type error
 * until it is classified here, and tests/integration/person-record-access
 * checks every role's payload against this and ACCESS.
 *
 * The calls that are not obvious from the matrix's words:
 *   - `slug`, `pronounsPublic`, `workEmail`, the affiliations: the listing, as
 *     they are what Find a therapist publishes.
 *   - `country` and `placedCountry`: Membership ("tier, status, country"), the
 *     country an audience is built from; `placedNation` and `unplacedReason`
 *     are about where the home address is, so contact.
 *   - `ends`: whether the renewal date is an end date, so Membership;
 *     `renewalNeedsConfirmation` is a renewal waiting on the card, so Payments.
 *   - `filingState`: archiving is a data act, so Record history and data
 *     requests.
 *   - `role`, `roles`: Sign-in and staff access.
 */
export const MEMBER_FIELD_ACCESS = {
  id: "person.basic",
  role: "person.signin",
  roles: "person.signin",
  slug: "person.listing",
  name: "person.basic",
  legalName: "person.private",
  pronouns: "person.basic",
  pronounsPublic: "person.listing",
  accessNeeds: "person.private",
  member: "person.basic",
  first: "person.basic",
  last: "person.basic",
  email: "person.basic",
  accreditation: "person.listing",
  registeredWith: "person.listing",
  memberOf: "person.listing",
  town: "person.contact",
  bio: "person.listing",
  settings: "person.listing",
  clientTypes: "person.listing",
  workTypes: "person.listing",
  tradingName: "person.listing",
  website: "person.listing",
  websiteChecks: "person.listing",
  languages: "person.listing",
  phone: "person.contact",
  address: "person.contact",
  addressLine2: "person.contact",
  postcode: "person.contact",
  country: "person.membership",
  placedCountry: "person.membership",
  placedNation: "person.contact",
  unplacedReason: "person.contact",
  placedAt: "person.contact",
  workEmail: "person.listing",
  trainedInstitutionIds: "person.listing",
  currentInstitutionIds: "person.listing",
  directoryOptIn: "person.listing",
  directoryListingAllowed: "person.listing",
  ukcpRegistered: "person.ukcp-status",
  ukcpFirstRegistered: "person.ukcp-file",
  ukcpRound: "person.ukcp-file",
  tierSlug: "person.membership",
  pendingTier: "person.membership",
  storedStatus: "person.membership",
  displayStatus: "person.membership",
  ends: "person.membership",
  stripeCollects: "person.membership",
  renewalNeedsConfirmation: "person.payments",
  freeYearStage: "person.membership",
  freeYearCourse: "person.membership",
  freeYearInstitution: "person.membership",
  freeYearRegistryEmail: "person.membership",
  freeYearDeclinedReason: "person.membership",
  renewalDate: "person.membership",
  joined: "person.membership",
  memberYears: "person.membership",
  hasPhoto: "person.basic",
  filingState: "person.records",
  erasureArchive: "person.records",
  passwordChangedAt: "person.signin",
  twoFactorSince: "person.signin",
  aiAccess: "person.signin",
  committee: "person.basic",
} as const satisfies Record<keyof AdminMemberFull, Capability>;

export type MemberField = keyof AdminMemberFull;

/**
 * The fields an `audience`-scoped grant reaches (the Emails admin: "tier,
 * status, country" of Membership, "registered or not" of UKCP registration
 * status). Each is reached only where its own capability is the one scoped.
 */
export const AUDIENCE_FIELDS: ReadonlySet<MemberField> = new Set<MemberField>(["tierSlug", "storedStatus", "displayStatus", "country", "placedCountry", "ukcpRegistered"]);

/** Whether `role` may read `field` of a person's record. Fail closed: an
 *  unknown role, and a scope the field is not part of, answer no. */
export function memberFieldVisible(who: Who, field: MemberField): boolean {
  const g = grantOf(who, MEMBER_FIELD_ACCESS[field]);
  if (typeof g === "string") return g !== "none";
  return g.scope === "audience" && AUDIENCE_FIELDS.has(field);
}

/**
 * The glance panel's Member since, from the record's `joined` ("06 May 2019", the
 * FIRST join) and `memberYears` (years actually a member, gaps left out, as the
 * member's own account counts them): "2019, 7 years", "2025, 1 year". Under a
 * year it is the year alone, as "2026, 0 years" read like a fault. §56: computed,
 * never stored.
 */
export function memberSince(joined: string, years: number | null): string {
  const year = joined.slice(-4);
  return years != null && years >= 1 ? `${year}, ${years} ${years === 1 ? "year" : "years"}` : year;
}

/**
 * The record's `renewalDate` from `current_period_end`: the London day the
 * renewal falls due on, as every other screen and email reads it.
 *
 * Stable for what the office types: `updateMember` writes a typed day D as
 * `${D}T00:00:00Z`, which is 00:00 on D in GMT and 01:00 on D in BST, so the
 * record reads D back either way. A Stripe or free-year instant between 23:00
 * and 00:00 UTC in BST is already the next London day, and reads as that.
 */
export function renewalDayKey(periodEnd: Date): string {
  return londonDayKey(periodEnd);
}

/**
 * The record's Paid to, as a day key: the last day paid for, the day before the
 * renewal falls due (`renewalDate`). Null without one. `lastDayPaidKey` is the
 * same day from the period end itself.
 */
export function paidToKey(renewalDate: string | null | undefined): string | null {
  return renewalDate && /^\d{4}-\d{2}-\d{2}$/.test(renewalDate) ? shiftDayKey(renewalDate, -1) : null;
}

/**
 * The last day paid for, from a period end: the record's Paid to, as a day key.
 *
 * 🛑 ONE DATE. Every "runs to", "ran to" and "until" a member or the office
 * reads names this day: /join, the student check, the renewal receipt, the
 * lapse notice, Turn off auto-renewal. "Renews on" and "ends on" name the
 * renewal day itself (`renewalDayKey`).
 */
export function lastDayPaidKey(periodEnd: Date): string {
  return shiftDayKey(renewalDayKey(periodEnd), -1);
}

/**
 * Whether the record offers Turn off auto-renewal, on its Renews row and under
 * the edit form's status picker: to a role that may change the membership
 * (Change tier's gate, so the Membership secretary and not the Treasurer), on a
 * record that is not archived, while Stripe is collecting (`stripeCollects`).
 */
export function offersAutoRenewalOff(who: Who, record: Pick<AdminMemberFull, "stripeCollects" | "filingState">): boolean {
  return can(who, "person.membership", "edit") && record.filingState !== "archived" && record.stripeCollects;
}

/** The fields every record carries: the first row of the matrix, which is what
 *  opening a record at all needs (`opensRecord`). */
type BasicField = { [K in MemberField]: (typeof MEMBER_FIELD_ACCESS)[K] extends "person.basic" ? K : never }[MemberField];

/** The record as `/api/members/<id>` sends it: the first row always, the rest
 *  only where the reader's role may read it. */
export type AdminMemberRecord = Pick<AdminMemberFull, BasicField> & Partial<Omit<AdminMemberFull, BasicField>>;

/** `full` narrowed to the fields `role` may read. The one place the record's
 *  payload is cut, so the service and the tests cut it the same way. */
export function recordFor(who: Who, full: AdminMemberFull): AdminMemberRecord {
  const out: Partial<Record<MemberField, unknown>> = {};
  for (const field of Object.keys(MEMBER_FIELD_ACCESS) as MemberField[]) if (memberFieldVisible(who, field)) out[field] = full[field];
  return out as AdminMemberRecord;
}

/**
 * THE RECORD AS THE ADMIN'S FORMS TAKE IT.
 *
 * A field the reader's role may not read never arrives. This gives each absent
 * field an empty value, so the edit forms and the derived values have one
 * shape to work with, and the screen decides what to DRAW from the table
 * (`memberFieldVisible`, `can`), never from these blanks: a blank here is not
 * "Not held", it is "not yours to see". Every tab, region and row of the
 * record asks its own row of the matrix.
 *
 * Not optional types instead: an `undefined` renders as quietly as a blank, so
 * it would not stop "Not held" standing over an address the role was not sent.
 */
export function asFullRecord(r: AdminMemberRecord): AdminMemberFull {
  return { ...ABSENT, ...r };
}

const ABSENT: Omit<AdminMemberFull, BasicField> = {
  role: "member",
  roles: [],
  slug: "",
  legalName: "",
  pronounsPublic: false,
  accessNeeds: "",
  accreditation: "",
  registeredWith: [],
  memberOf: [],
  town: "",
  bio: "",
  settings: [],
  clientTypes: [],
  workTypes: [],
  tradingName: "",
  website: "",
  websiteChecks: [],
  languages: "",
  phone: "",
  address: "",
  addressLine2: "",
  postcode: "",
  country: "",
  placedCountry: null,
  placedNation: null,
  unplacedReason: null,
  placedAt: null,
  workEmail: "",
  trainedInstitutionIds: [],
  currentInstitutionIds: [],
  directoryOptIn: false,
  directoryListingAllowed: false,
  ukcpRegistered: false,
  ukcpFirstRegistered: null,
  ukcpRound: "june",
  tierSlug: null,
  pendingTier: null,
  storedStatus: null,
  displayStatus: null,
  ends: false,
  stripeCollects: false,
  renewalNeedsConfirmation: false,
  freeYearStage: null,
  freeYearCourse: null,
  freeYearInstitution: null,
  freeYearRegistryEmail: null,
  freeYearDeclinedReason: null,
  renewalDate: "",
  joined: "",
  memberYears: null,
  filingState: "member",
  erasureArchive: null,
  passwordChangedAt: "",
  twoFactorSince: "",
  aiAccess: false,
};

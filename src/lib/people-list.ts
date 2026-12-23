/**
 * THE PEOPLE LIST, ROW BY ROW OF THE MATRIX (#802; docs/staff-permissions.md
 * §2.5, "The People list's row fields and facets").
 *
 * Every field of a People row belongs to one row of the agreed matrix, as every
 * field of a person's record does (MEMBER_FIELD_ACCESS, lib/member-admin.ts).
 * `listMembers` sends a field only when the reader's role may read it on the
 * list, so a field it may not read is ABSENT from the JSON, and the People
 * screen draws a facet or a column only when its field is one the role reads.
 *
 * Client-safe: the service cuts the rows with it, the admin draws with it, and
 * the saved-view gate checks a filter against it, so the three cannot disagree.
 */
import { can, grantOf, reaches, type Capability, type Who } from "./capabilities.js";
import type { MemberStatus } from "./member-status.js";
import type { WelcomeFollowUp } from "./welcome-reminders.js";
import { NOT_PLACED, type AttendedKind, type PeopleFilters, type StoredPeopleFilter } from "./people-filter.js";

/** One row of the People list, as `queryPeople` builds it (the admin mirrors it
 *  as `Member` in src/admin/data.ts). */
export type MemberRecord = {
  id: string;
  /** What the Society calls them (§75). Read THIS, not the pair below. */
  name: string;
  /** @deprecated The dying pair. `nameOf()` resolves it; do not add a new read. */
  first: string;
  /** @deprecated The dying pair. */
  last: string;
  email: string;
  /** The tier's SLUG — null for a non-member person (attendee/contact).
   *
   *  🛑 The slug, not a code: it is what the People facet filters on, what the
   *  membership report drills through with, and what a saved view stores. */
  tier: string | null;
  /** The tier's own name ("Student member") — the ONE label the badge, the
   *  facet, the pickers and both CSV exports render. Read from the row rather
   *  than mapped, so a tier added today is labelled today. */
  tierName: string | null;
  /** What the tier costs, in pence, straight from `membership_tiers`. Rendered
   *  with `tierPrice()` (£0 → "Free"). */
  tierPricePennies: number | null;
  status: MemberStatus;
  renewal: "Auto" | "Manual";
  renews: string;
  /** `cancel_at` is set — the date in `renews` is when the membership ENDS, not
   *  when it renews. The phone card's figure label reads it (the table column
   *  says "Renews / ends" for every row because a header cannot vary). */
  ends: boolean;
  joined: string;
  /** Years actually a member, gaps left out; null with no history. */
  memberYears: number | null;
  accreditation: string;
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  /** Opted in to the "Find a therapist" public listing. */
  directoryOptIn: boolean;
  /** A headshot exists in storage (serve via /api/members/<id>/photo). */
  hasPhoto: boolean;
  /** The country the member is IN: where their address PLACED them when it
   *  geocoded, else what they typed, else null (`effectiveCountry` in
   *  lib/placed-country.ts). This is what the Country facet, the map and the
   *  campaign audiences read, so a member is in one country everywhere. */
  country: string | null;
  /** For a UK member: England / Scotland / Wales / Northern Ireland as the
   *  postcode service (or Nominatim) said; null when nothing said, which the
   *  rail files as "No postcode". Always null outside the UK. */
  nation: string | null;
  /** A postcode or town that is NOT on the map (`isUnplaced`,
   *  lib/placed-country.ts) — the Country group's "Not placed" option, so the
   *  secretary can reach the rows of "Addresses that could not be placed"
   *  from the list. False for a member with nothing to place by. */
  unplaced: boolean;
  /** What kind of person they are, derived from real records rather than set
   *  by hand (services/people-facets.ts). Event ids they spoke at; calendar
   *  years they donated in; on the committee now; consenting to the newsletter
   *  now. */
  spokeAt: string[];
  donatedYears: string[];
  onCommittee: boolean;
  newsletter: boolean;
  /** The latest start of an event of each kind they attended
   *  (`ATTENDED_KINDS`), ISO; a kind never attended is absent. */
  lastAttended: Partial<Record<AttendedKind, string>>;
  /** Registered with UKCP through the Society (the record's switch). */
  ukcpRegistered: boolean;
  /** Registered, and their renewal for the cycle just finished is not in. */
  ukcpRenewalOutstanding: boolean;
  /** Sent the cut-over welcome: when, when reminded, and whether they have set
   *  up (services/welcome-reminders.ts). Null when never sent it. */
  welcome: WelcomeFollowUp | null;
  /** The FILING axis (design Rev B §37-38). */
  filingState: string | null;
  /** Where a free first year has got to: `freeYearStage` in lib/free-year.ts,
   *  shared with the admin bundle, so the list, the record and the review
   *  screen cannot answer differently. Null for everybody who has not applied
   *  for one. */
  freeYearStage: string | null;
  /** Phone, town, postcode and practice locations as the search box reads them
   *  (`peopleSearchText`, lib/people-filter.ts). Never drawn. */
  searchText: string;
  /** Where the home address placed them, for a place search
   *  (`PeopleFilters.place`); null when it placed them nowhere. */
  point: { lat: number; lng: number } | null;
  /** Their town, else their postcode district: shown on the row, so a search
   *  by place says why each person matched. */
  locality: string;
};

export type ListField = keyof MemberRecord;

/**
 * WHICH ROW OF THE MATRIX EACH FIELD OF A PEOPLE ROW BELONGS TO. `satisfies`
 * makes a new field of `MemberRecord` a type error until it is classified here.
 *
 * The calls that are not obvious from the matrix's words, most of them the
 * record's (MEMBER_FIELD_ACCESS) made again:
 *   - `onCommittee`: row 1 names committee positions; `hasPhoto`, the photo.
 *   - `tierPricePennies`: the Rate column, what this person's membership costs.
 *     Membership, and not one of the audience's parts.
 *   - `renewal` (auto or manual): "how they renew", so Payments.
 *   - `nation` and `unplaced`: where the home address placed them, so contact.
 *   - `searchText`: phone and addresses, so contact; without it the search box
 *     reads name and email only. `point` and `locality`: where they live.
 *   - `spokeAt`: Events, and not attendance; `lastAttended`: Events, the
 *     attendance; `newsletter`: Emails and preferences; `donatedYears`:
 *     Donations.
 *   - `ukcpRenewalOutstanding`: where this year's submission has got to, which is
 *     UKCP registration status and not the UKCP file.
 *   - `filingState`: archiving is a data act, so Record history.
 */
export const LIST_FIELD_ACCESS = {
  id: "person.basic",
  name: "person.basic",
  first: "person.basic",
  last: "person.basic",
  email: "person.basic",
  hasPhoto: "person.basic",
  onCommittee: "person.basic",
  welcome: "person.membership",
  tier: "person.membership",
  tierName: "person.membership",
  tierPricePennies: "person.membership",
  status: "person.membership",
  renews: "person.membership",
  ends: "person.membership",
  joined: "person.membership",
  memberYears: "person.membership",
  country: "person.membership",
  freeYearStage: "person.membership",
  renewal: "person.payments",
  accreditation: "person.listing",
  settings: "person.listing",
  clientTypes: "person.listing",
  workTypes: "person.listing",
  directoryOptIn: "person.listing",
  nation: "person.contact",
  unplaced: "person.contact",
  searchText: "person.contact",
  point: "person.contact",
  locality: "person.contact",
  spokeAt: "person.events",
  lastAttended: "person.events",
  ukcpRegistered: "person.ukcp-status",
  ukcpRenewalOutstanding: "person.ukcp-status",
  donatedYears: "person.donations",
  newsletter: "person.comms",
  filingState: "person.records",
} as const satisfies Record<ListField, Capability>;

/**
 * The fields an `audience`-scoped grant reaches on the list: tier, status and
 * country of the membership, registered with UKCP or not, and attendance
 * (AUDIENCE_PARTS in lib/capabilities.ts). Not where a UKCP renewal has got to.
 */
export const LIST_AUDIENCE_FIELDS: ReadonlySet<ListField> = new Set<ListField>(["tier", "tierName", "status", "country", "ukcpRegistered", "lastAttended"]);

/**
 * Whether `role`'s People list carries `field`.
 *
 * The role must reach the list at all; then it must read the field's row, whole
 * or (for an audience part) scoped to the audience. A list that is itself
 * scoped to the audience (the Emails admin: "Build audiences from rows 1, 5, 8,
 * 12", note 6) carries the first row and the audience's parts and nothing else,
 * whatever else the role reads on a record: its Emails and preferences are for
 * "did she get it?", not a facet. Fail closed.
 */
export function listFieldVisible(who: Who, field: ListField): boolean {
  const list = grantOf(who, "people.list");
  if (list === "none") return false;
  const cap = LIST_FIELD_ACCESS[field];
  const audiencePart = LIST_AUDIENCE_FIELDS.has(field);
  if (typeof list === "object" && !(list.scope === "audience" && (cap === "person.basic" || audiencePart))) return false;
  const g = grantOf(who, cap);
  if (typeof g === "string") return g !== "none";
  return g.scope === "audience" && audiencePart;
}

/** The fields every row carries: the first row of the matrix. */
type BasicListField = { [K in ListField]: (typeof LIST_FIELD_ACCESS)[K] extends "person.basic" ? K : never }[ListField];

/** A People row as `/api/members` sends it: the first row always, the rest only
 *  where the reader's role may read it on the list. */
export type PeopleRow = Pick<MemberRecord, BasicListField> & Partial<Omit<MemberRecord, BasicListField>>;

/** `row` narrowed to the fields `role` may read on the list. The one place a
 *  People row is cut, so the service and the tests cut it the same way. */
export function rowFor(who: Who, row: MemberRecord): PeopleRow {
  const out: Partial<Record<ListField, unknown>> = {};
  for (const field of Object.keys(LIST_FIELD_ACCESS) as ListField[]) if (listFieldVisible(who, field)) out[field] = row[field];
  return out as PeopleRow;
}

/**
 * Whether an ARCHIVED person is on this role's list at all.
 *
 * Archived people are filed away (§29): hidden by default, out of every
 * headline figure and every audience without an explicit Filing tick. Whether
 * somebody is archived is Record history (row 13), so a role that cannot read
 * it cannot tick it either, and gets the list without them rather than rows it
 * could not tell apart from the rest.
 */
export function listsArchived(who: Who): boolean {
  return listFieldVisible(who, "filingState");
}

/**
 * WHICH FIELD EACH DIMENSION OF A FILTER READS, for a saved view and for a
 * drill-through. Three dimensions read a second field for one of their values:
 * "Not placed" in Country is where the address placed them (contact),
 * "Archived" in Filing is the filing state (Filing's other two values are the
 * membership status put another way, lib/filing.ts), and "Renewal outstanding" in
 * UKCP status is where the renewal has got to.
 */
const FILTER_FIELD: Record<keyof PeopleFilters, ListField> = {
  statuses: "status",
  categories: "status",
  tiers: "tier",
  renewal: "renewal",
  directory: "directoryOptIn",
  countries: "country",
  nations: "nation",
  filing: "status",
  approval: "freeYearStage",
  spokeAt: "spokeAt",
  donated: "donatedYears",
  committee: "onCommittee",
  newsletter: "newsletter",
  attended: "lastAttended",
  attendedWithin: "lastAttended",
  ukcp: "ukcpRegistered",
  welcome: "welcome",
  q: "name",
  place: "point",
};
const FILTER_VALUE_FIELD: Partial<Record<keyof PeopleFilters, Record<string, ListField>>> = {
  countries: { [NOT_PLACED]: "unplaced" },
  filing: { Archived: "filingState" },
  ukcp: { renewal_outstanding: "ukcpRenewalOutstanding" },
};

/** The legacy singular `status` a stored view may carry reads what `statuses`
 *  reads; an unknown key reads nothing this list has, so it fails closed. */
const fieldOfKey = (key: string): ListField | null => (key === "status" ? "status" : ((FILTER_FIELD as Record<string, ListField>)[key] ?? null));

/**
 * Whether `role`'s People list can evaluate `filter`: every dimension it asks
 * something of, and every value it asks, reads a field the list carries.
 *
 * 🛑 THE GATE ON SAVING A VIEW (services/saved-views.ts). A saved view is also
 * an email audience, so a role that could store a filter on a field it cannot
 * read could mail the people behind it and read their names on the campaign:
 * the Emails admin "cannot filter by payments, donations or the UKCP file"
 * (note 6). A donors' audience is saved by whoever reads donations, and handed
 * over.
 */
export function filterReadableBy(who: Who, filter: StoredPeopleFilter | Partial<PeopleFilters>): boolean {
  if (!reaches(who, "people.list")) return false;
  for (const [key, value] of Object.entries(filter)) {
    const asked = Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value.trim() !== "" : value != null;
    if (!asked) continue;
    const field = fieldOfKey(key);
    if (!field || !listFieldVisible(who, field)) return false;
    const byValue = FILTER_VALUE_FIELD[key as keyof PeopleFilters];
    // A single value is checked as a list of one: a stored filter is JSON and
    // may hold either.
    if (byValue) for (const v of [value].flat()) if (typeof v === "string" && byValue[v] && !listFieldVisible(who, byValue[v]!)) return false;
  }
  return true;
}

/** The map: every geocoded person's pin, which is where their home address
 *  placed them (row 2, "their pin on the staff map"), on the whole list. */
export function seesMap(who: Who): boolean {
  return can(who, "people.list", "read") && can(who, "person.contact", "read");
}

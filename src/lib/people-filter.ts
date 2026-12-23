/**
 * The People filter — ONE definition of the list-filter shape and the ONE
 * predicate that evaluates it, shared by the admin People island (rows, facet
 * counts, saved-view highlight) and the campaign audience resolver in
 * services/campaigns.ts (counts, recipients).
 *
 * 🛑 THE LIST YOU SEE IS THE LIST YOU MAIL. A saved view doubles as an email
 * audience, so both sides run THIS predicate over the same people payload: a
 * second implementation silently drops every key it does not know, and the
 * audience then mails the people that key was there to exclude. A facet added
 * here (field and matcher clause together, in this file) is honoured by both,
 * and a stored filter carrying a key this module does not know is REFUSED as
 * an audience (`filterIsHandled`) rather than widened.
 */
import { UK_CANONICAL } from "./countries.js";
import { CONFERENCE_CATEGORY } from "./event-comp.js";
import { filingBucketOf, passesFilingFilter, type FilingBucket } from "./filing.js";
import { isMembershipStatus, type MemberStatus } from "./member-status.js";
import { nameOf } from "./member-name.js";
import { nationBucketOf } from "./placed-country.js";

export type PeopleFilters = {
  /** A LIST, not one value — the Reports drill-through ("168 former UK
   *  members") needs a shape the left rail can show and reproduce. */
  statuses: MemberStatus[];
  /** One unified "Category" dimension (OR within it): "member", or one of the
   *  two derived non-member kinds ("event_attendee" / "non_member"). A stored
   *  view may carry a retired person-tag value here; it matches nobody, which
   *  is the fail-closed answer. */
  categories: string[];
  tiers: string[];
  renewal: string[];
  /** Directory-listing opt-in (members only): "Opted in" / "Not opted in". */
  directory: string[];
  /** Country the member is IN — where the address placed them, else what they
   *  typed (NO_COUNTRY bucket when neither). */
  countries: string[];
  /** UK nation — England / Scotland / Wales / Northern Ireland, or "No postcode"
   *  for a UK member nothing could place in one (`NATION_BUCKETS`). Offered
   *  only while United Kingdom is ticked, and it narrows the UK members in the
   *  result and nobody else — see the clause in `matchesPeopleFilter`. */
  nations: string[];
  /** The FILING axis (design Rev B §33, §37-38). Separate from `statuses` on
   *  purpose: membership state and filing state answer different questions. */
  filing: FilingBucket[];
  /** Free-year applications, by which wait they are in — `freeYearStage` keys,
   *  never its labels (a saved view keeps the token). A dimension of its own
   *  rather than a Status value, because Status is the stored membership enum
   *  put into English and one of these people reads "Pending" exactly like an
   *  unpaid join does; the difference is WHO is holding it up. */
  approval: string[];
  /** Events they spoke at, by event id (OR within it). A speaker linked on the
   *  event, or the author of an accepted proposal for it. */
  spokeAt: string[];
  /** Calendar years they gave a donation in (UK time), as "2025". */
  donated: string[];
  /** `YES` / `NO`: holds a committee appointment now. */
  committee: string[];
  /** `YES` / `NO`: consenting to the newsletter now, from the consent record. */
  newsletter: string[];
  /** Kinds of event they attended (`ATTENDED_KINDS`, OR within it), looking
   *  back as far as `attendedWithin` says. */
  attended: string[];
  /** How far back `attended` looks (`ATTENDED_WITHIN`); "" is ever. Asks
   *  nothing while `attended` is empty. */
  attendedWithin: string;
  /** UKCP status (`UKCP_STATUSES`, OR within it). */
  ukcp: string[];
  /** Of those sent the welcome, who has set up (`WELCOME_STATES`,
   *  lib/welcome-reminders.ts). */
  welcome: string[];
  q: string;
  /** A PLACE IS A FILTER, not a text match: an area resolved once, when the
   *  search was looked up (`/api/members/map-place`), and stored as numbers so
   *  the list, the map, a saved view and its audience all ask the same
   *  question of the same coordinates. While set it answers the search in
   *  place of `q`'s text, which stays in the box. */
  place: PlaceFilter | null;
};

/** The area a place search covers: everyone inside the place's boundary, and
 *  when fewer than 10 are, also everyone within `radiusMiles` of its point
 *  (the 10th-nearest mapped person, rounded up to a plain step). */
export type PlaceFilter = {
  /** The search text it answers. */
  q: string;
  /** What it is called: "EC1A 1BB", "Ely". */
  label: string;
  lat: number;
  lng: number;
  box: { south: number; north: number; west: number; east: number } | null;
  radiusMiles: number | null;
};

export const EMPTY_PEOPLE_FILTERS: PeopleFilters = {
  statuses: [],
  categories: [],
  tiers: [],
  renewal: [],
  directory: [],
  countries: [],
  nations: [],
  filing: [],
  approval: [],
  spokeAt: [],
  donated: [],
  committee: [],
  newsletter: [],
  attended: [],
  attendedWithin: "",
  ukcp: [],
  welcome: [],
  q: "",
  place: null,
};

/**
 * The two stored tokens of a yes/no facet, and the words the rail shows for
 * them. Tokens rather than labels because a saved view keeps what it stored.
 */
export const YES = "yes";
export const NO = "no";
export const YES_NO_LABEL: Record<string, string> = { [YES]: "Yes", [NO]: "No" };

/**
 * What the person facets are called, ONE place: what kind of person somebody
 * is comes from their real records, never a label somebody typed. The rail
 * titles and the active-filter summary both read this.
 */
export const PERSON_FACET_TITLE = {
  spokeAt: "Spoke at",
  donated: "Donated",
  committee: "On the committee",
  newsletter: "Newsletter subscriber",
  attended: "Attended",
  ukcp: "UKCP status",
  welcome: "Welcome email",
} as const;

/**
 * The Attended facet: a KIND of event and a period, never a list of events.
 * The kinds read the event's category slug (the label is renameable, the slug
 * is not): Conference is `conference`, Workshop or CPD is `workshop` or `cpd`,
 * and Any event is every event, with a category or without.
 */
export const ATTENDED_KINDS = ["conference", "workshop_cpd", "any"] as const;
export type AttendedKind = (typeof ATTENDED_KINDS)[number];
export const ATTENDED_KIND_LABEL: Record<AttendedKind, string> = { conference: "Conference", workshop_cpd: "Workshop or CPD", any: "Any event" };

export function attendedKindsOf(category: string | null | undefined): AttendedKind[] {
  if (category === CONFERENCE_CATEGORY) return ["conference", "any"];
  if (category === "workshop" || category === "cpd") return ["workshop_cpd", "any"];
  return ["any"];
}

/** The periods, as stored, in the order the rail offers them. */
export const ATTENDED_WITHIN = ["1y", "3y", "5y", ""] as const;
export const ATTENDED_WITHIN_LABEL: Record<string, string> = { "1y": "In the last year", "3y": "In the last 3 years", "5y": "In the last 5 years", "": "Ever" };
const WITHIN_YEARS: Record<string, number> = { "1y": 1, "3y": 3, "5y": 5 };

/** The earliest event start a period reaches back to: null for ever, and
 *  undefined for a token this module does not know (it matches nobody). */
export function attendedSince(within: string, now: Date): Date | null | undefined {
  if (within === "") return null;
  if (!Object.hasOwn(WITHIN_YEARS, within)) return undefined;
  const since = new Date(now);
  since.setUTCFullYear(since.getUTCFullYear() - WITHIN_YEARS[within]!);
  return since;
}

/** The UKCP status facet. Registered and Not registered are the record's
 *  switch; Renewal outstanding is a registered person whose renewal for the year
 *  just finished in their own round is not in, so it sits inside Registered. */
export const UKCP_STATUSES = ["registered", "renewal_outstanding", "not_registered"] as const;
export const UKCP_STATUS_LABEL: Record<string, string> = { registered: "Registered", renewal_outstanding: "Renewal outstanding", not_registered: "Not registered" };

/** How the Spoke at facet names an event: its title, with the year when the
 *  title does not already carry it, so two annual conferences stay two. */
export function spokeAtLabel(title: string, startsAt: string | Date | null): string {
  const year = startsAt ? new Date(startsAt).getUTCFullYear() : null;
  if (year == null || Number.isNaN(year) || title.includes(String(year))) return title;
  return `${title} (${year})`;
}

/** What saved_views.filter (jsonb) actually holds: a partial filter, possibly
 *  with the legacy singular `status` the pre-0119 system views were seeded
 *  with — and, being stored JSON, possibly values outside today's unions
 *  (plain string[], not MemberStatus[]/FilingBucket[]). Normalise before
 *  matching; an unknown VALUE simply matches nothing (fail closed), while an
 *  unknown KEY makes the whole filter unofferable (filterIsHandled). */
export type StoredPeopleFilter = {
  status?: unknown;
  statuses?: string[];
  categories?: string[];
  tiers?: string[];
  renewal?: string[];
  directory?: string[];
  countries?: string[];
  nations?: string[];
  filing?: string[];
  approval?: string[];
  spokeAt?: string[];
  donated?: string[];
  committee?: string[];
  newsletter?: string[];
  attended?: string[];
  attendedWithin?: string;
  ukcp?: string[];
  welcome?: string[];
  q?: string;
  place?: unknown;
};

const HANDLED_KEYS = new Set<string>(["status", "statuses", "categories", "tiers", "renewal", "directory", "countries", "nations", "filing", "approval", "spokeAt", "donated", "committee", "newsletter", "attended", "attendedWithin", "ukcp", "welcome", "q", "place"]);

/** Does this stored filter contain ONLY keys the matcher understands? A key it
 *  doesn't is a promise it can't keep — the caller must refuse the audience
 *  (fail closed), never resolve it minus the unknown dimension. */
export function filterIsHandled(f: StoredPeopleFilter): boolean {
  return Object.keys(f).every((k) => HANDLED_KEYS.has(k));
}

/**
 * The four tier CODES an older saved view may hold, and the slug each one
 * meant.
 *
 * 🛑 THIS IS STORED-DATA REPAIR, NOT A TIER LIST. The People facet writes the
 * tier's slug into `saved_views.filter`, which is what the row actually holds;
 * a view stored with a code (`{"tiers":["UK"]}`) would otherwise match nobody,
 * silently, and for a CAMPAIGN AUDIENCE as well as for a list. Nothing writes
 * these values, so this map does not grow: a fifth tier never had a code. It
 * can go once no stored view holds one.
 */
const LEGACY_TIER_CODE_SLUG: Record<string, string> = { UK: "uk-member", INTL: "intl-member", STU: "student", LIFE: "life" };

/** Fold the legacy singular `status` into `statuses` and upgrade legacy tier
 *  codes to slugs. Here rather than in the People island so the server
 *  normalises stored views identically before matching them as audiences.
 *
 *  🛑 AN UNKNOWN VALUE STAYS, AND MATCHES NOBODY. Dropping one would empty its
 *  dimension, and an empty dimension asks nothing: a misspelt status would
 *  count, list and MAIL everyone. Every dimension here fails closed. */
export function normaliseStoredFilter(f: StoredPeopleFilter): Partial<PeopleFilters> {
  const { status, statuses, filing, tiers, place, ...rest } = f;
  const out: Partial<PeopleFilters> = {
    ...rest,
    ...(place !== undefined ? { place: normalisePlace(place) } : {}),
    // A status Harbour doesn't know is in no row's status, so it selects no one.
    ...(statuses ? { statuses: statuses as MemberStatus[] } : {}),
    // A value that is neither a known code nor a slug rides along unchanged and
    // matches nobody, which is the fail-closed behaviour every other dimension
    // here has.
    ...(tiers ? { tiers: tiers.map((t) => LEGACY_TIER_CODE_SLUG[t] ?? t) } : {}),
    // Unknown stored filing values ride along unchanged: passesFilingFilter
    // matches them against real buckets, so they select no one (fail closed).
    ...(filing ? { filing: filing as FilingBucket[] } : {}),
  };
  if (status == null || out.statuses?.length) return out;
  // The legacy key, misspelt or not a string, fails closed the same way.
  return { ...out, statuses: [(typeof status === "string" ? status : String(status)) as MemberStatus] };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A stored place, checked. Anything malformed becomes a place nobody is in
 *  (fail closed), never no place at all, which would widen the view to
 *  everyone. */
export function normalisePlace(v: unknown): PlaceFilter | null {
  if (v == null) return null;
  const o = v as Partial<Record<keyof PlaceFilter, unknown>>;
  const b = o.box as Partial<Record<"south" | "north" | "west" | "east", unknown>> | null | undefined;
  const box = b && finite(b.south) && finite(b.north) && finite(b.west) && finite(b.east) ? { south: b.south, north: b.north, west: b.west, east: b.east } : null;
  const radiusMiles = finite(o.radiusMiles) && o.radiusMiles > 0 ? o.radiusMiles : null;
  const ok = typeof o === "object" && finite(o.lat) && finite(o.lng) && (box !== null || radiusMiles !== null);
  return {
    q: typeof o.q === "string" ? o.q : "",
    label: typeof o.label === "string" ? o.label : "",
    lat: ok ? (o.lat as number) : NaN,
    lng: ok ? (o.lng as number) : NaN,
    box: ok ? box : null,
    radiusMiles: ok ? radiusMiles : null,
  };
}

/** Straight-line distance in miles (haversine), as the public directory measures. */
export function milesBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Is this point in the place's area? The one test the list, the map and the
 *  audience all use. No point (not geocoded, or not readable) is never in. */
export function inPlace(point: { lat: number; lng: number } | null | undefined, place: PlaceFilter): boolean {
  if (!point) return false;
  const { box, radiusMiles } = place;
  if (box && point.lat >= box.south && point.lat <= box.north && point.lng >= box.west && point.lng <= box.east) return true;
  return radiusMiles != null && Number.isFinite(place.lat) && milesBetween(place.lat, place.lng, point.lat, point.lng) <= radiusMiles;
}

/** The country bucket. Mirrors the Members-by-country report's "(not given)"
 *  label exactly, so its rows drill to a matching facet rather than to nothing. */
export const NO_COUNTRY = "(not given)";
export const countryBucketOf = (country: string | null | undefined): string => country?.trim() || NO_COUNTRY;

/**
 * The Country group's other extra option: a member whose
 * address could place them and has not — a postcode the postcode service does
 * not know, a town Nominatim did not find, or a provider that did not answer.
 * Not a country, and not exclusive of one: the same member also files under
 * the country they typed, so ticking this beside "United Kingdom" adds them
 * rather than intersecting. The report "Addresses that could not be placed"
 * lists the same people with the reason; this is the secretary's way to reach
 * them from the list.
 */
export const NOT_PLACED = "Not placed";

/** The fields the predicate reads — the flat MemberRecord shape the People API
 *  serves (derived status/tier/renewal, both filing axes, the person facets). */
export type FilterablePerson = {
  /** The name as shown (`nameOf`), title and all. */
  name?: string;
  first: string;
  last: string;
  email: string | null;
  status: MemberStatus;
  tier: string | null;
  renewal: string;
  directoryOptIn: boolean;
  /** The country they are IN (placed, else typed) — see MemberRecord. */
  country: string | null;
  /** The placed UK nation, null when unknown or outside the UK. */
  nation: string | null;
  /** A placeable address that is not on the map (`isUnplaced` in
   *  lib/placed-country.ts) — what the Country group's "Not placed" option
   *  ticks. Optional so a caller that has not carried it fails CLOSED: the
   *  option then matches nobody rather than everybody. */
  unplaced?: boolean;
  filingState: string | null;
  /** The person facets, each derived from a real record (services/
   *  people-facets.ts). Optional so a caller that has not carried one fails
   *  CLOSED: a tick on it then matches nobody, "No" included. */
  spokeAt?: string[];
  donatedYears?: string[];
  onCommittee?: boolean;
  newsletter?: boolean;
  /** The latest start of an attended event of each kind, ISO; a kind never
   *  attended is absent. */
  lastAttended?: Partial<Record<string, string>>;
  ukcpRegistered?: boolean;
  ukcpRenewalOutstanding?: boolean;
  /** Null when never sent the welcome. */
  welcome?: { setUp: boolean } | null;
  /** Where a free-year application has got to — `freeYearStage` in
   *  lib/free-year.ts, resolved server-side so the browser gets a fact rather
   *  than three columns across two tables to re-derive. Null for everybody who
   *  has not applied for one, which is nearly everybody. */
  freeYearStage: string | null;
  /** Where they are and how to reach them, as the search box reads it
   *  (`peopleSearchText`). Contact details, so absent for a role that may not
   *  read them, whose search then reads name and email only. */
  searchText?: string;
  /** Where their home address placed them (contact details), for a place
   *  search. Absent or null: in no place. */
  point?: { lat: number; lng: number } | null;
};

/**
 * The place half of the People search: phone, town, postcode and every
 * practice location's name, town and postcode, lowercased, as words.
 *
 * A postcode goes in twice, "n5 2tx" and "ec1a1bb", so it is found typed either
 * way; the box matches at the START of a word (`matchesSearchText`), so "N5"
 * finds the district and not EN5. A phone goes in as typed and as digits.
 */
export function peopleSearchText(p: {
  phone?: string | null;
  town?: string | null;
  postcode?: string | null;
  places?: readonly { label?: string | null; town?: string | null; postcode?: string | null }[];
}): string {
  const words: string[] = [];
  const add = (v: string | null | undefined) => {
    const t = v?.trim().toLowerCase().replace(/\s+/g, " ");
    if (t) words.push(t);
  };
  const postcode = (v: string | null | undefined) => {
    const compact = v?.replace(/\s+/g, "").toLowerCase() ?? "";
    if (!compact) return;
    add(/^[a-z]{1,2}\d[a-z\d]?\d[a-z]{2}$/.test(compact) ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : v);
    add(compact);
  };
  if (p.phone) {
    add(p.phone);
    add(p.phone.replace(/\D/g, ""));
  }
  add(p.town);
  postcode(p.postcode);
  for (const l of p.places ?? []) {
    add(l.label);
    add(l.town);
    postcode(l.postcode);
  }
  return words.join(" | ");
}

/** Lowercased, with commas, bars and brackets read as spaces and runs of
 *  space as one: "Cambridge, UK" and "cambridge uk" are the same words. */
const searchWords = (s: string): string => s.toLowerCase().replace(/[|,()]/g, " ").replace(/\s+/g, " ").trim();

/**
 * Does `needle` start a word of the search text? A postcode district typed
 * alone ("EC1A", "SW1") is the whole district: it matches "EC1A 1BB" and "EC1A",
 * not EC1V or SW19.
 */
export function matchesSearchText(searchText: string | undefined, needle: string): boolean {
  const n = searchWords(needle);
  if (!searchText || !n) return false;
  const hay = ` ${searchWords(searchText)} `;
  return /^[a-z]{1,2}\d[a-z\d]?$/.test(n) ? hay.includes(` ${n} `) : hay.includes(` ${n}`);
}

/**
 * The search half of the filter: the place when one is set, else the text
 * against name and email, and the place text (`searchText`) the person
 * carries. `readsPlace` false reads name and email only, as a saved view
 * saved by a role without contact details was seen by its saver.
 */
export function matchesSearch(m: FilterablePerson, f: Pick<PeopleFilters, "q" | "place">, readsPlace = true): boolean {
  if (f.place) return inPlace(m.point, f.place);
  const needle = f.q.trim().toLowerCase();
  if (needle === "") return true;
  return `${nameOf({ fullName: m.name, firstName: m.first, lastName: m.last })} ${m.email ?? ""}`.toLowerCase().includes(needle) || (readsPlace && matchesSearchText(m.searchText, needle));
}

/** A yes/no facet: no tick passes everybody; otherwise the person's fact has
 *  to be KNOWN and ticked. An absent fact passes neither box. */
function yesNoOk(ticked: string[], fact: boolean | undefined): boolean {
  if (ticked.length === 0) return true;
  if (fact === undefined) return false;
  return ticked.includes(fact ? YES : NO);
}

/** Attended one of the ticked kinds within the period. */
function attendedOk(kinds: string[], within: string, last: Partial<Record<string, string>> | undefined, now: Date): boolean {
  if (kinds.length === 0) return true;
  const since = attendedSince(within, now);
  if (!last || since === undefined) return false;
  return kinds.some((k) => {
    const at = Object.hasOwn(last, k) ? last[k] : undefined;
    return at != null && (since === null || at >= since.toISOString());
  });
}

function ukcpOk(ticked: string[], m: FilterablePerson): boolean {
  if (ticked.length === 0) return true;
  return (
    (ticked.includes("registered") && m.ukcpRegistered === true) ||
    (ticked.includes("not_registered") && m.ukcpRegistered === false) ||
    (ticked.includes("renewal_outstanding") && m.ukcpRenewalOutstanding === true)
  );
}

function welcomeOk(ticked: string[], welcome: FilterablePerson["welcome"]): boolean {
  if (ticked.length === 0) return true;
  return welcome != null && ticked.includes(welcome.setUp ? "set_up" : "not_set_up");
}

/** One predicate for everything that filters: the People rows, the facet
 *  counts, the saved-view counts AND the campaign audiences all agree by
 *  construction. `hasOpenErasure` keeps a record with an open erasure request
 *  visible despite the §29 archived-hidden default (see passesFilingFilter). */
export function matchesPeopleFilter(m: FilterablePerson, f: PeopleFilters, hasOpenErasure = false, now: Date = new Date(), readsPlace = true): boolean {
  // Category is OR-within-dimension. A person is a Society "member" only if they
  // actually hold/held a membership; else event attendee / non-member. Nothing
  // else is a category: what kind of person somebody is is derived (the
  // person facets below).
  const categoryOk =
    f.categories.length === 0 ||
    (f.categories.includes("member") && isMembershipStatus(m.status)) ||
    (f.categories.includes("event_attendee") && m.status === "Event attendee") ||
    (f.categories.includes("non_member") && m.status === "Non-member");
  // ARCHIVED IS HIDDEN BY DEFAULT (§29) — and therefore excluded from every
  // audience with no explicit filing tick, before consent is even consulted.
  const filingOk = passesFilingFilter(filingBucketOf({ membershipStatus: m.status, filingState: m.filingState }), f.filing, hasOpenErasure);

  return (
    categoryOk &&
    filingOk &&
    // An archived person is never "Active", even one an open erasure request keeps
    // in the list: the Active view counts what `activeMemberCount` counts.
    (f.statuses.length === 0 || (f.statuses.includes(m.status) && !(m.status === "Active" && m.filingState === "archived"))) &&
    // 🛑 TIER ALONE, WITH NO MEMBERSHIP TEST ON IT. Ticking
    // "Student member" gives everyone whose membership names that tier, former
    // members included: the line above is where "current" gets asked, and
    // finding a lapsed student is what the two ticks together are for. This is
    // the one tier count in Harbour that does not go through
    // `liveMembership(now)`; tests/unit/membership-check-chokepoint.test.ts
    // names it as an exception and looks for the words TIER ALONE above.
    (f.tiers.length === 0 || (m.tier != null && f.tiers.includes(m.tier))) &&
    (f.renewal.length === 0 || f.renewal.includes(m.renewal)) &&
    (f.directory.length === 0 || f.directory.includes(m.directoryOptIn ? "Opted in" : "Not opted in")) &&
    // "Not placed" is an OR beside the countries, not a country of its own: an
    // unplaced member still has the country they typed, and a tick on both is
    // a wider list, like any two ticks in one group.
    (f.countries.length === 0 || f.countries.includes(countryBucketOf(m.country)) || (f.countries.includes(NOT_PLACED) && m.unplaced === true)) &&
    // A nation tick narrows the UK PORTION of the result and nothing else: a
    // member outside the UK is unaffected by it (they answer to the Country
    // tick above), and a UK member has to be in a ticked nation. So "No
    // postcode" cannot widen a view to the rest of the world — outside the UK
    // the clause is simply not asked — and ticking Ireland beside a UK nation
    // adds the Irish members it promised rather than nobody. It also keeps the
    // Country group's other counts alive while a nation is ticked, where
    // scoping the whole result to the UK would zero every other country.
    (f.nations.length === 0 || countryBucketOf(m.country) !== UK_CANONICAL || f.nations.includes(nationBucketOf(m.nation))) &&
    (f.approval.length === 0 || (m.freeYearStage != null && f.approval.includes(m.freeYearStage))) &&
    (f.spokeAt.length === 0 || (m.spokeAt ?? []).some((id) => f.spokeAt.includes(id))) &&
    (f.donated.length === 0 || (m.donatedYears ?? []).some((y) => f.donated.includes(y))) &&
    yesNoOk(f.committee, m.onCommittee) &&
    yesNoOk(f.newsletter, m.newsletter) &&
    attendedOk(f.attended, f.attendedWithin, m.lastAttended, now) &&
    ukcpOk(f.ukcp, m) &&
    welcomeOk(f.welcome, m.welcome) &&
    matchesSearch(m, f, readsPlace)
  );
}

/**
 * 🛑 WHO IS IN PEOPLE, defined ONCE: whoever passes the predicate above with
 * nothing ticked. That is every non-deleted person the server sends less the
 * archived, which §29 hides by default and keeps out of every headline figure,
 * except a record held in the list by an open erasure request (lib/filing.ts).
 * The unfiltered list, the Everyone view (stored filter `{}`, migration 0043)
 * and the People headline all count exactly this.
 *
 * Anything that states how many people there are goes through here, or the
 * headline and the list disagree.
 */
export function isInPeople(m: FilterablePerson, hasOpenErasure = false): boolean {
  return matchesPeopleFilter(m, EMPTY_PEOPLE_FILTERS, hasOpenErasure);
}

/** The People headline's figures. The parts are taken over the same people as
 *  the total, so they add up to it: `archived` is only ever a record an open
 *  erasure request keeps in the list. */
export type PeopleCensus = { total: number; current: number; former: number; archived: number; noMembership: number };

export function peopleCensus(people: readonly { person: FilterablePerson; hasOpenErasure: boolean }[]): PeopleCensus {
  return censusOf(people.filter(({ person, hasOpenErasure }) => isInPeople(person, hasOpenErasure)).map(({ person }) => person));
}

/** The same figures over people already chosen, with no further gate: the
 *  People headline counts the rows the list shows under the view, filters and
 *  search, so a view's number is its own. */
export function censusOf(people: readonly FilterablePerson[]): PeopleCensus {
  const c: PeopleCensus = { total: 0, current: 0, former: 0, archived: 0, noMembership: 0 };
  for (const person of people) {
    c.total++;
    const bucket: FilingBucket | null = filingBucketOf({ membershipStatus: person.status, filingState: person.filingState });
    if (bucket === "Current") c.current++;
    else if (bucket === "Lapsed") c.former++;
    else if (bucket === "Archived") c.archived++;
    else c.noMembership++;
  }
  return c;
}

import { useTabKeys } from "./HarbourTabs";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { can, roleCan } from "../lib/capabilities";
import type { BasemapStyles } from "../lib/basemap";
import { filterReadableBy, listFieldVisible, seesMap, type ListField } from "../lib/people-list";
import { countLine, filterSummary } from "../lib/print.js";
import { FREE_YEAR_STAGE_LABEL, FREE_YEAR_WAITS } from "../lib/free-year";
import { isMembershipStatus, isMemberStatus, MEMBERSHIP_STATUSES } from "../lib/member-status";

import { avatarColors, initialsFromName } from "../lib/avatar";
import { downloadCsv } from "./download";
import { BulkBar, BulkBtn } from "./BulkBar";
import { Dialog } from "./Dialog";
import { ROW_HIGHLIGHT, useRowKeyboard } from "./useRowKeyboard";
import { loadJson, loadMessage, useLoad } from "./useLoad";

import {
  parseDate,
  tenure,
  tierNameForSlug,
  tierRankForSlug,
  type Me,
  type Member,
  type MembershipTierOption,
  type SpokeAtEvent,
  type Status,
} from "./data";
import { longDate, shortDate, tierPrice } from "../lib/format";
import { FacetGroup, ListLayout, ListPager } from "./ListLayout";
import { PrintButton, PrintCaption } from "./Print";
import { ListSearchBar } from "./ListSearchBar";
import { PeopleSidebar } from "./SectionRails";
import { ArchivedTag, StatusTag } from "./Shell";
import { StackedCard, StackedCards } from "./StackedCard";
import { FILING_BUCKETS, FILING_HINT, FILING_LABEL, filingBucketOf, type FilingBucket } from "../lib/filing";
import {
  ATTENDED_KIND_LABEL,
  ATTENDED_KINDS,
  ATTENDED_WITHIN,
  ATTENDED_WITHIN_LABEL,
  countryBucketOf,
  EMPTY_PEOPLE_FILTERS,
  matchesPeopleFilter,
  NO,
  normaliseStoredFilter,
  NOT_PLACED,
  PERSON_FACET_TITLE,
  censusOf,
  peopleCensus,
  spokeAtLabel,
  UKCP_STATUS_LABEL,
  UKCP_STATUSES,
  YES,
  YES_NO_LABEL,
  type FilterablePerson,
  type PeopleFilters,
  type PlaceFilter,
} from "../lib/people-filter";
import { UK_CANONICAL } from "../lib/countries";
import { WELCOME_STATE_LABEL, WELCOME_STATES } from "../lib/welcome-reminders";
import { NATION_BUCKETS, nationBucketOf } from "../lib/placed-country";
import { useConfirm } from "./useConfirm";
import { SortHeader as SortHead } from "./SortHeader";
import { inputRowCls } from "./field-styles";

import type { ExploreMember } from "../components/DirectoryExplore";
import { nearestFirst, offersPlace, placeLookupWanted } from "../lib/people-map-place";
import { ORG_SHORT_NAME } from "../lib/org";

// Leaflet + the map component are heavy and list-view-only: code-split so the
// People list doesn't pay for them until someone switches to the Map view.
const DirectoryExplore = lazy(() => import("../components/DirectoryExplore"));

// People — the one list of everyone Harbour tracks, over the ONE person model
// (docs/people-model.md): every non-deleted person is a row. The member category /
// "Event attendee" / "Non-member" are DERIVED (membership, ticket), and so is
// every other kind of person: Spoke at, Donated, On the committee and
// Newsletter subscriber each read a real record.
//
// One Category facet, the person facets, and member-only facets
// (membership/renewal) that simply never match non-members.
//
// Faceted filtering, free-text search, sort, pagination, row selection → bulk
// bar (CSV export, archive), and keyboard-first navigation: focus the search
// box, ↓/↑ to move the highlight, Enter to open the record, Esc to clear.
//
// Saved views are server-persisted (saved_views, seeded system views) and shared
// with campaign/reminder audiences — a view saved here is targetable there.

// Everyone Harbour tracks is one PERSON (a members-table row). "Member" / "event
// attendee" / "non-member" are derived from relationships, and so is the rest.
type Person = {
  key: string;
  name: string;
  first: string;
  last: string;
  email: string | null;
  href: string;
  member: Member;
};

type Renewal = "Auto" | "Manual";
// The filter shape and its predicate live in lib/people-filter.ts, SHARED with
// the server's campaign-audience resolver — the list you see is the list you
// mail. Add a facet there (field + matcher clause together), never here alone.
type Filters = PeopleFilters;
// Persisted saved view (GET /api/saved-views): system + shared + own personal.
// The server stores a partial filter; we merge it with EMPTY to a full Filters.
type ServerView = {
  id: string;
  name: string;
  scope: "system" | "shared" | "personal";
  filter: Filters;
  mine: boolean;
  /** Its search reads place text, as its saver's list did. */
  searchReadsPlace: boolean;
  /** Who its search selects, from the server, when this role's rows cannot
   *  answer it as the saver's did (services/saved-views.ts). */
  searchIds?: string[];
};
type RawView = Omit<ServerView, "filter" | "searchReadsPlace"> & { filter: Partial<Filters>; searchReadsPlace?: boolean };
const fromServer = (v: RawView): ServerView => ({ ...v, searchReadsPlace: v.searchReadsPlace === true, filter: { ...EMPTY_PEOPLE_FILTERS, ...normaliseStoredFilter(v.filter) } });

/** How the search half of a filter is answered: by the rows themselves
 *  (reading place text or not), or by the ids a saved view's search selects. */
type SearchEval = { readsPlace: boolean } | { ids: ReadonlySet<string> };
const OWN_SEARCH: SearchEval = { readsPlace: true };
const PEOPLE_NOUN = ["person", "people"] as const;

const EMPTY: Filters = EMPTY_PEOPLE_FILTERS;
const RENEWALS: Renewal[] = ["Auto", "Manual"];
// 🛑 NO TIER LIST HERE: a module constant gives a new tier a "—" badge and no
// facet to drill into. The tiers arrive as a PROP, from the same
// `/api/members` payload as the people (see `MembershipTierOption`).

// Column-header sorting (the table standard — clickable headers, not a dropdown).
// "type" sorts members by tier; for every member-only key, contacts sort after
// members regardless of direction (they have no value to order by).
type SortKey = "surname" | "type" | "rate" | "renews" | "status" | "tenure";
type Sort = { key: SortKey; dir: "asc" | "desc" };
const STATUS_RANK: Record<Status, number> = { Active: 0, "Former member": 1, Pending: 2, "Event attendee": 3, "Non-member": 4 };
const ts = (s: string) => (s ? parseDate(s) : 0); // empty (e.g. pending renewal) sorts first
// 🛑 BOTH TIER SORTS READ THE DATA, not a literal map: `sort` is the tier's
// place in the canonical order, and the rate is the tier's own price in
// pence, so the Rate column sorts by what the tiers screen says it costs.
const compareMembers = (key: Exclude<SortKey, "surname">, a: Member, b: Member, tiers: MembershipTierOption[]): number => {
  switch (key) {
    case "type":
      // Non-members (no tier at all) after every tier, including a slug no tier
      // answers to — which `tierRankForSlug` already puts last among tiers.
      return (a.tier ? tierRankForSlug(tiers, a.tier) : tiers.length + 1) - (b.tier ? tierRankForSlug(tiers, b.tier) : tiers.length + 1);
    case "rate":
      return (a.tierPricePennies ?? -1) - (b.tierPricePennies ?? -1);
    case "renews":
      return ts(a.renews) - ts(b.renews);
    case "status":
      return STATUS_RANK[a.status] - STATUS_RANK[b.status];
    case "tenure":
      return ts(a.joined) - ts(b.joined);
  }
};
const bySurname = (a: Person, b: Person) => a.last.localeCompare(b.last) || a.first.localeCompare(b.first);

/** The first letter of a name, ignoring punctuation. `null` if it has none. */
const initialOf = (s: string): string | null => s.match(/\p{L}/u)?.[0] ?? null;

/** The phone card's kicker: WHAT THE LIST IS SORTED BY, per the §91 anatomy.
 *
 *  Design names it "the surname initial on people", which is the answer for the
 *  default sort and only that one. The column headers are a `lg` affordance, so
 *  a phone almost always sees the default — but "almost always" is not a rule,
 *  and a half-width desktop window sorted by Renews would otherwise show a
 *  column of unexplained initials over a list ordered by date. Reading the sort
 *  key costs six lines and cannot go stale. */
const kickerOf = (p: Person, key: SortKey, tiers: MembershipTierOption[]): string => {
  switch (key) {
    // 🛑 THE FIRST LETTER, not the first character. An organisation filed as a
    // person can have a surname that starts with punctuation — the seed's "CEC
    // College" / "(UKCP)" is the shape, and real ones exist — and a card
    // kickered "(" reads as a rendering fault rather than as a sort position.
    // It costs a little honesty: that row does sort before the As, and its
    // kicker says U. A letter is the thing a scanning eye is looking for,
    // and the exact seat of one bracketed row is not what the kicker is for.
    case "surname": return (initialOf(p.last) ?? initialOf(p.first) ?? "—").toUpperCase();
    case "type": return p.member.tier ? tierNameForSlug(tiers, p.member.tier) : "No membership";
    case "rate": return p.member.tierPricePennies != null ? tierPrice(p.member.tierPricePennies) : "No rate";
    case "renews": return p.member.renews ? `Renews ${p.member.renews}` : "No renewal date";
    case "status": return p.member.status;
    case "tenure": return tenure(p.member.memberYears) || "Not a member";
  }
};

/** "Welcomed 5 Jan 2027 · reminded 19 Jan 2027, 2 Feb 2027". */
const welcomeLine = (w: { sentAt: string; remindedAt: string[] }): string =>
  [`Welcomed ${shortDate(new Date(w.sentAt))}`, ...(w.remindedAt.length ? [`reminded ${w.remindedAt.map((at) => shortDate(new Date(at))).join(", ")}`] : [])].join(" · ");

// System views are seeded in the DB (migration 0043) and fetched like the rest.

/**
 * The table's columns, with only the ones the role's list carries
 * (lib/people-list.ts). Written out whole for each shape rather
 * than assembled, because Tailwind only builds a class it can read in the
 * source: every column for a role that reads the membership, and Person, Type
 * and Status for one that reads its audience's parts (the Emails admin).
 */
const COLS_ALL = "grid grid-cols-[28px_1.6fr_0.9fr_0.4fr_0.8fr_0.9fr_0.7fr] items-center gap-x-4";
const COLS_AUDIENCE = "grid grid-cols-[28px_1.6fr_0.9fr_0.9fr] items-center gap-x-4";
const PAGE_SIZE = 25;

/** The filing bucket for a People row. Thin adapter over the shared rule. */
const bucketOf = (p: Person): FilingBucket | null => filingBucketOf({ membershipStatus: p.member.status, filingState: p.member.filingState });

const countryOf = (p: Person): string => countryBucketOf(p.member?.country);
/** The UK-nation bucket. Only asked of a UK member — see the group below. */
const nationOf = (p: Person): string => nationBucketOf(p.member?.nation);

// One predicate for everything that filters: the rows, the facet counts, the
// saved-view counts AND the server's campaign audiences all agree by
// construction — the predicate itself lives in lib/people-filter.ts.
const filterableOf = (p: Person): FilterablePerson => ({
  ...p.member,
  name: p.name,
  first: p.first,
  last: p.last,
  email: p.email,
  country: p.member.country ?? null,
  nation: p.member.nation ?? null,
  filingState: p.member.filingState ?? null,
  freeYearStage: p.member.freeYearStage ?? null,
});
const matches = (p: Person, f: Filters, hasOpenErasure = false, ev: SearchEval = OWN_SEARCH): boolean =>
  "ids" in ev
    ? ev.ids.has(p.member.id) && matchesPeopleFilter(filterableOf(p), { ...f, q: "", place: null }, hasOpenErasure)
    : matchesPeopleFilter(filterableOf(p), f, hasOpenErasure, undefined, ev.readsPlace);

// Order-independent signature of a filter set — used to highlight the matching
// saved view and to detect "any filter active".
const fkey = (f: Filters) =>
  [
    [...f.statuses].sort(),
    f.q,
    [...f.categories].sort(),
    [...f.tiers].sort(),
    [...f.renewal].sort(),
    [...f.directory].sort(),
    [...f.countries].sort(),
    [...f.nations].sort(),
    [...f.filing].sort(),
    [...f.approval].sort(),
    [...f.spokeAt].sort(),
    [...f.donated].sort(),
    [...f.committee].sort(),
    [...f.newsletter].sort(),
    [...f.attended].sort(),
    f.attended.length ? f.attendedWithin : "",
    [...f.ukcp].sort(),
    [...f.welcome].sort(),
    f.place ? `${f.place.lat},${f.place.lng},${f.place.radiusMiles ?? ""},${f.place.box ? Object.values(f.place.box).join(",") : ""}` : "",
  ].join("|");

/** What a saved view stores: the person facets only when something is ticked
 *  in them, so a view with no tick there carries no key an older reader would
 *  refuse as unknown (lib/people-filter.ts, `filterIsHandled`). */
const storedFilter = (f: Filters): Partial<Filters> => {
  const { spokeAt, donated, committee, newsletter, attended, attendedWithin, ukcp, welcome, place, ...rest } = f;
  return {
    ...rest,
    ...(place ? { place } : {}),
    ...(spokeAt.length ? { spokeAt } : {}),
    ...(donated.length ? { donated } : {}),
    ...(committee.length ? { committee } : {}),
    ...(newsletter.length ? { newsletter } : {}),
    ...(welcome.length ? { welcome } : {}),
    ...(attended.length ? { attended } : {}),
    ...(attended.length && attendedWithin ? { attendedWithin } : {}),
    ...(ukcp.length ? { ukcp } : {}),
  };
};

// normaliseStoredFilter (legacy singular `status` → `statuses`) lives in
// lib/people-filter.ts so the server normalises stored views identically
// before matching them as audiences.

/**
 * Filters carried in the URL, so a filtered list is linkable.
 *
 * For Reports drill-through ("142 Active UK members" → those people), which
 * is the whole reason that section is worth having: the count and the people stop
 * living in different places. Keep the accepted keys in step with `Filters` — a
 * value this doesn't understand is IGNORED rather than guessed at, since landing on
 * a silently-wrong set of people is worse than landing on all of them.
 */
function filtersFromUrl(params: URLSearchParams): Filters {
  // getAll, so ?status=Active&status=Pending works — and a single ?status=…,
  // which is what every existing report drill and shared link sends, still lands
  // as a one-item list rather than being dropped.
  const statuses = params.getAll("status").filter(isMemberStatus);
  const tier = params.get("tier");
  const category = params.get("category");
  const country = params.get("country");
  const nation = params.get("nation");
  const attended = params.getAll("attended").filter((k) => (ATTENDED_KINDS as readonly string[]).includes(k));
  const within = params.get("attendedWithin") ?? "";
  return {
    ...EMPTY,
    statuses,
    // 🛑 NOT VALIDATED AGAINST A LIST OF TIERS, deliberately. This runs before
    // the tiers are loaded, and the value is a SLUG the membership report has
    // just grouped by: a tier that exists by definition. A slug nothing
    // matches yields an empty list, which is the honest answer.
    tiers: tier ? [tier] : [],
    categories: category ? [category] : [],
    // The Members-by-country report's nation rows send `nation` beside
    // `country=United Kingdom`. A nation is a tick INSIDE the UK option, so a
    // link carrying one without the UK gets the UK ticked for it — otherwise
    // the group the tick lives in would not be on screen to clear it from.
    countries: country ? [country] : nation ? [UK_CANONICAL] : [],
    nations: nation ? [nation] : [],
    attended,
    attendedWithin: attended.length && (ATTENDED_WITHIN as readonly string[]).includes(within) ? within : "",
    ukcp: params.getAll("ukcp").filter((v) => (UKCP_STATUSES as readonly string[]).includes(v)),
    welcome: params.getAll("welcome").filter((v) => (WELCOME_STATES as readonly string[]).includes(v)),
    q: params.get("q") ?? "",
    place: placeFromUrl(params),
  };
}

/** A place search in the URL (`placeParams`), so reload and Back keep it. */
function placeFromUrl(params: URLSearchParams): PlaceFilter | null {
  const at = params.get("at")?.split(",").map(Number);
  if (!at || at.length !== 2 || !at.every(Number.isFinite)) return null;
  const b = params.get("box")?.split(",").map(Number);
  const box = b && b.length === 4 && b.every(Number.isFinite) ? { south: b[0]!, west: b[1]!, north: b[2]!, east: b[3]! } : null;
  const within = Number(params.get("within"));
  const radiusMiles = Number.isFinite(within) && within > 0 ? within : null;
  if (!box && radiusMiles == null) return null;
  const q = params.get("q") ?? "";
  return { q, label: params.get("near") || q, lat: at[0]!, lng: at[1]!, box, radiusMiles };
}

/** The URL for a filter set: the view, and a place search with its text. The
 *  rail's ticks are not written there (a drill-through's are read, once). */
function paramsFor(f: Filters, view: string | null): URLSearchParams {
  const p = new URLSearchParams();
  if (view === "map") p.set("view", "map");
  if (f.place) {
    p.set("q", f.q);
    p.set("near", f.place.label);
    p.set("at", `${f.place.lat},${f.place.lng}`);
    if (f.place.radiusMiles != null) p.set("within", String(f.place.radiusMiles));
    if (f.place.box) p.set("box", [f.place.box.south, f.place.box.west, f.place.box.north, f.place.box.east].join(","));
  }
  return p;
}

export function PeopleList({
  members,
  tiers,
  spokeAtEvents = [],
  me,
  basemap,
  onChanged,
}: {
  members: Member[];
  /** Every membership tier, in canonical order — from the same `/api/members`
   *  payload as the people, so the badge, the facet and the Rate column all
   *  speak the database's vocabulary rather than a copy of it. */
  tiers: MembershipTierOption[];
  /** The events anybody listed spoke at, newest first, from the same payload:
   *  the Spoke at facet's options. */
  spokeAtEvents?: SpokeAtEvent[];
  me: Me;
  basemap?: BasemapStyles;
  onChanged?: () => void;
}) {
  const navigate = useNavigate();
  // WHAT THIS ROLE'S LIST CARRIES. A field it may not read never arrives
  // (`rowFor`, lib/people-list.ts), so the facet, the column and the tool built
  // on it are not drawn: decided here from the table, never from a blank in the
  // rows.
  const role = me.roles;
  const shows = (field: ListField) => listFieldVisible(role, field);
  const readsRecords = can(role, "people.list", "read") && can(role, "person.records", "read");
  const showsMap = seesMap(role);
  const showsFullColumns = shows("renews") && shows("joined") && shows("tierPricePennies");
  const COLS = showsFullColumns ? COLS_ALL : COLS_AUDIENCE;
  const canExport = can(role, "people.export", "read");
  const canArchive = can(role, "person.records", "edit");
  const canSelect = canExport || canArchive;
  const [urlParams, setUrlParams] = useSearchParams();
  const [filters, setFiltersState] = useState<Filters>(() => filtersFromUrl(urlParams));
  // The URL and the rail share the filter state, and either can take over:
  //  - a NEW query string (second drill from Reports, or the People nav's plain
  //    "/") applies its filters; without this, a second drill would show the
  //    first drill's people, and the nav item would appear to do nothing;
  //  - a manual rail change takes ownership: consumed drill params are stripped so
  //    a refresh or a shared URL can't resurrect a filter the user already cleared.
  //    The ref stops that strip from bouncing back through this effect and wiping
  //    the very change the user just made.
  const takingOver = useRef(false);
  // `view=map` is the URL's too, so a reload or Back keeps the map; it is not a
  // filter, so switching views leaves the filters alone.
  const filterParamsKey = (() => {
    const p = new URLSearchParams(urlParams);
    p.delete("view");
    return p.toString();
  })();
  useEffect(() => {
    if (takingOver.current) {
      takingOver.current = false;
      return;
    }
    setFiltersState(filtersFromUrl(urlParams));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- urlParams is stable per search string
  }, [filterParamsKey]);
  // The latest filters, so a change made from a function knows what it changes.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const setFilters = (next: Filters | ((f: Filters) => Filters)) => {
    const n = typeof next === "function" ? next(filtersRef.current) : next;
    filtersRef.current = n;
    const target = paramsFor(n, urlParams.get("view"));
    if (target.toString() !== urlParams.toString()) {
      takingOver.current = true;
      setUrlParams(target, { replace: true });
    }
    setFiltersState(n);
  };
  const [sort, setSort] = useState<Sort>({ key: "surname", dir: "asc" });
  const { confirm, confirmDialog } = useConfirm();
  // How many duplicate groups are waiting, for the rail button's count, so the
  // button says there is work behind it. Zero renders as no suffix: "(0)"
  // invites a pointless click. A failure leaves `data` null (`useLoad`), not a
  // counted zero. No message here on purpose: this is a count on a button, and
  // the rail already carries the one line it has room for (`viewsError` below).
  const { data: duplicates } = useLoad<{ groups?: unknown[] }>("the duplicates", readsRecords ? "/api/members/duplicates" : null);
  const dupCount = duplicates ? (duplicates.groups?.length ?? 0) : null;
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  // Open erasure requests, keyed by member id — the due chip (design Rev B §30).
  // A logged request is not a discharged one and the two must never look the
  // same, so this stays visible on the row until somebody records it as met.
  const [openErasures, setOpenErasures] = useState<Record<string, { dueAt: string; daysLeft: number | null }>>({});
  // Open requests whose PERSON has been erased but whose request nobody has
  // recorded as discharged. They have no row to sit on, and dropping them
  // would let erasing somebody silently un-count the very obligation the
  // erasure was meant to answer. They get their own list below the chip,
  // each with the discharge the record can no longer offer.
  const [unattachedErasures, setUnattachedErasures] = useState<{ id: string; personLabel: string; dueAt: string; daysLeft: number | null }[]>([]);
  const [erasureCounts, setErasureCounts] = useState<{ open: number; overdue: number }>({ open: 0, overdue: 0 });
  // Deliberately NOT part of `Filters`: this is a "show me the outstanding
  // obligations" view, not a dimension of the register. Putting it in Filters
  // would let it be saved into a view and shared, and a saved view that quietly
  // means "only people we owe an erasure to" is not a thing anyone wants to
  // inherit.
  const [dueOnly, setDueOnly] = useState(false);
  useEffect(() => {
    // Record history and data requests: not asked for a role that cannot read
    // them, which would only be refused.
    if (!readsRecords) return;
    fetch("/api/members/erasure-requests")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { open: Record<string, { dueAt: string; daysLeft: number | null }>; unattached?: { id: string; personLabel: string; dueAt: string; daysLeft: number | null }[]; openCount?: number; overdueCount?: number }) => {
        setOpenErasures(d.open);
        setUnattachedErasures(d.unattached ?? []);
        // Counted server-side over the REQUESTS: two requests logged against one
        // person are two obligations, and the member-keyed map can only show one.
        setErasureCounts({ open: d.openCount ?? Object.keys(d.open).length, overdue: d.overdueCount ?? 0 });
      })
      // A failure here must not take the People list down with it: the chip is a
      // decoration on a working list, not the list itself.
      .catch(() => setOpenErasures({}));
  }, [members, readsRecords]);
  const [views, setViews] = useState<ServerView[]>([]);
  // The view last clicked, so the heading names it when two share a filter.
  const [clickedViewId, setClickedViewId] = useState<string | null>(null);
  const [viewsOpen, setViewsOpen] = useState(false);
  const [page, setPage] = useState(0);
  const view: "list" | "map" = showsMap && urlParams.get("view") === "map" ? "map" : "list";
  const setView = (v: "list" | "map") => {
    const p = new URLSearchParams(urlParams);
    if (v === "map") p.set("view", "map");
    else p.delete("view");
    setUrlParams(p);
  };
  // The map's data (all geocoded members) is fetched lazily the first time the
  // Map view is opened — separate from the list rows (whole register, different
  // shape), so it never slows the default list load.
  const [mapMembers, setMapMembers] = useState<ExploreMember[] | null>(null);
  const [mapError, setMapError] = useState<string | null>(null);
  // 🛑 A REFUSED WRITE SAYS SO. Saving, deleting a view and discharging an
  // erasure request each check the response: a non-2xx ignored would show the
  // OPPOSITE of what happened (the view still in the rail as though the delete
  // had not been pressed, the request still due with no reason given).
  //
  // `viewsError` also carries the rail's LOAD failure: one line, in the one
  // place the rail has for saying anything, rather than a second red line under
  // the first. See the load effect below.
  const [viewsError, setViewsError] = useState<string | null>(null);
  const [dischargeError, setDischargeError] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [draftName, setDraftName] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  // Focus the name field when the "save view" form opens (user-initiated, so
  // it's a focus-move rather than an on-load autofocus).
  useEffect(() => {
    if (naming) nameInputRef.current?.focus();
  }, [naming]);

  // Saved views are persisted (system + shared + own). Merge each partial filter
  // with EMPTY so the rest of the component always has a full Filters object.
  // 🛑 AN EMPTY RAIL IS AN ANSWER, AND SAVED VIEWS ARE PEOPLE'S OWN WORK. A
  // failure says so (`viewsError`) rather than leaving a bare empty rail, which
  // reads as "your saved views are gone" and prompts building one again beside
  // the ones still there.
  useEffect(() => {
    loadJson<{ views?: RawView[] }>("the saved views", "/api/saved-views")
      .then((d) => setViews((d.views ?? []).map(fromServer)))
      .catch((e: unknown) => setViewsError(loadMessage(e)));
  }, []);

  // Fetch the map feed once, the first time the Map view is opened.
  useEffect(() => {
    if (view !== "map" || mapMembers !== null) return;
    fetch("/api/members/map")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { members: ExploreMember[] }) => setMapMembers(d.members))
      .catch((e: unknown) => setMapError(e instanceof Error ? e.message : "Failed to load the map"));
  }, [view, mapMembers]);

  const people = useMemo<Person[]>(
    () => members.map((m) => ({ key: `m:${m.id}`, name: m.name, first: m.first, last: m.last, email: m.email, href: `/people/${m.id}`, member: m })),
    [members],
  );

  // Countries present in the data, most-populous first — so the facet's "More (N)"
  // cap hides the long tail rather than an arbitrary alphabetical slice. A ticked
  // country is always included, even if it isn't in the top of the list.
  const countryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of people) counts.set(countryOf(p), (counts.get(countryOf(p)) ?? 0) + 1);
    // "Not placed" is ticked through the same `countries` list but is not a
    // country: it is rendered as its own option below, so padding it in here
    // would draw it twice (two children with one key, one counting 0).
    for (const c of filters.countries) if (c !== NOT_PLACED && !counts.has(c)) counts.set(c, 0);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c);
  }, [people, filters.countries]);

  // The Spoke at options: every event the payload names, plus any a saved view
  // or link ticked that is no longer there, so a tick can always be cleared.
  const spokeAtOptions = useMemo(() => {
    const known = spokeAtEvents.map((e) => ({ id: e.id, label: spokeAtLabel(e.title, e.startsAt) }));
    const extra = filters.spokeAt.filter((id) => !spokeAtEvents.some((e) => e.id === id)).map((id) => ({ id, label: "Deleted event" }));
    return [...known, ...extra];
  }, [spokeAtEvents, filters.spokeAt]);
  const spokeAtLabelFor = (id: string): string => spokeAtOptions.find((o) => o.id === id)?.label ?? "Deleted event";
  // The Donated options: every year anybody listed gave in, newest first.
  const donatedYears = useMemo(() => {
    const years = new Set<string>(filters.donated);
    for (const p of people) for (const y of p.member.donatedYears ?? []) years.add(y);
    return [...years].sort((a, b) => b.localeCompare(a));
  }, [people, filters.donated]);

  // New text drops a place looked up for other text.
  const setQ = (q: string) => setFilters((f) => ({ ...f, q, place: f.place && f.place.q.trim().toLowerCase() === q.trim().toLowerCase() ? f.place : null }));
  const flip = <T,>(arr: T[], v: T): T[] => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  const toggleCategory = (v: string) => setFilters((f) => ({ ...f, categories: flip(f.categories, v) }));
  const toggleStatus = (v: Status) => setFilters((f) => ({ ...f, statuses: flip(f.statuses, v) }));
  const toggleTier = (v: string) => setFilters((f) => ({ ...f, tiers: flip(f.tiers, v) }));
  const toggleRenewal = (v: Renewal) => setFilters((f) => ({ ...f, renewal: flip(f.renewal, v) }));
  const toggleDirectory = (v: string) => setFilters((f) => ({ ...f, directory: flip(f.directory, v) }));
  const toggleApproval = (v: string) => setFilters((f) => ({ ...f, approval: flip(f.approval, v) }));
  const toggleFiling = (v: FilingBucket) => setFilters((f) => ({ ...f, filing: flip(f.filing, v) }));
  const toggleSpokeAt = (v: string) => setFilters((f) => ({ ...f, spokeAt: flip(f.spokeAt, v) }));
  const toggleDonated = (v: string) => setFilters((f) => ({ ...f, donated: flip(f.donated, v) }));
  const toggleCommittee = (v: string) => setFilters((f) => ({ ...f, committee: flip(f.committee, v) }));
  const toggleNewsletter = (v: string) => setFilters((f) => ({ ...f, newsletter: flip(f.newsletter, v) }));
  const toggleWelcome = (v: string) => setFilters((f) => ({ ...f, welcome: flip(f.welcome, v) }));
  // The period belongs to the ticks: it goes when the last one does.
  const toggleAttended = (v: string) =>
    setFilters((f) => {
      const attended = flip(f.attended, v);
      return { ...f, attended, attendedWithin: attended.length ? f.attendedWithin : "" };
    });
  const setAttendedWithin = (v: string) => setFilters((f) => ({ ...f, attendedWithin: v }));
  const toggleUkcp = (v: string) => setFilters((f) => ({ ...f, ukcp: flip(f.ukcp, v) }));
  /** The headline: everyone in People, not the current rows — see the note on
   *  the header. `isInPeople` (lib/people-filter.ts) is the one definition, the
   *  same one the unfiltered list and the Everyone view count by. */
  const census = useMemo(
    () => peopleCensus(people.map((p) => ({ person: filterableOf(p), hasOpenErasure: !!openErasures[p.member.id] }))),
    [people, openErasures],
  );
  /** The obligation count, server-side over the requests themselves — including
   *  the ones whose person has been erased, which no row can carry. `rowsShown`
   *  is what clicking through will actually narrow to, so the chip can say when
   *  those two differ rather than appearing to lie. */
  const dueCounts = {
    ...erasureCounts,
    rowsShown: Object.keys(openErasures).length,
  };
  const toggleIn = flip;
  const toggleSel = (key: string) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /** Record a request as met (§30). The row is kept and the due date stays on
   *  it — "received on the 3rd, completed on the 19th" is the answer the Society
   *  may be asked for years later, and this is the only place it exists. */
  const dischargeRequest = async (id: string, label: string) => {
    if (
      !(await confirm({
        title: `Record ${label}’s erasure request as completed`,
        facts: ["The request stays on file, dated today."],
        // Not destructive: this files an answer, it does not remove the row —
        // which is the whole point of the paragraph above.
        tone: "primary",
        confirmLabel: "Record it as completed",
        cancelLabel: "Leave it open",
      }))
    )
      return;
    setDischargeError(null);
    const r = await fetch(`/api/members/erasure-requests/${id}/discharge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    if (!r.ok) {
      setDischargeError(`Couldn’t record that request as completed: HTTP ${r.status}`);
      return;
    }
    const wasOverdue = (unattachedErasures.find((x) => x.id === id)?.daysLeft ?? 0) < 0;
    setUnattachedErasures((list) => list.filter((x) => x.id !== id));
    setErasureCounts((c) => ({ open: Math.max(0, c.open - 1), overdue: Math.max(0, c.overdue - (wasOverdue ? 1 : 0)) }));
  };

  const applyView = (v: ServerView) => {
    setClickedViewId(v.id);
    setFilters(v.filter);
  };
  const clearFilters = () => setFilters(EMPTY);
  const saveView = async () => {
    const name = draftName.trim() || `View ${views.filter((v) => v.mine).length + 1}`;
    setViewsError(null);
    const r = await fetch("/api/saved-views", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, filter: storedFilter(filters) }) });
    const d: { view?: RawView; error?: string } = await r.json().catch(() => ({}));
    if (r.ok && d.view) {
      const saved = fromServer(d.view);
      setViews((vs) => [...vs, saved]);
      setClickedViewId(saved.id);
    }
    // The form closes either way, so without this the name simply vanished and
    // no view appeared — which reads as the rail failing to refresh.
    else setViewsError(`Couldn’t save “${name}”: ${d.error ?? `HTTP ${r.status}`}`);
    setNaming(false);
    setDraftName("");
  };
  const removeView = async (id: string) => {
    const v = views.find((x) => x.id === id);
    if (
      !(await confirm({
        title: v ? `Delete the saved view “${v.name}”` : "Delete this saved view",
        facts: ["Nothing restores it."],
        confirmLabel: "Delete the view",
        cancelLabel: "Keep it",
      }))
    )
      return;
    setViewsError(null);
    const r = await fetch(`/api/saved-views/${id}`, { method: "DELETE" });
    if (r.ok) setViews((vs) => vs.filter((v) => v.id !== id));
    else {
      // A refusal names why (a scheduled email still goes to it, say).
      const why = ((await r.json().catch(() => ({}))) as { error?: string }).error;
      setViewsError(why && r.status !== 404 ? why : `Couldn’t delete${v ? ` “${v.name}”` : " that view"}: HTTP ${r.status}`);
    }
  };

  // Only the views this role's list can evaluate. One that filters on a field
  // the rows do not carry would count nobody here and show an empty list,
  // though it is still an audience the role may send to from Emails (a donors'
  // view, handed over: note 6). A search the server answered (`searchIds`) is
  // evaluable whatever it read.
  const allViews = views.filter((v) => filterReadableBy(role, v.searchIds ? { ...v.filter, q: "", place: null } : v.filter));
  const activeKey = fkey(filters);
  // 🛑 A SHARED VIEW GIVES ONE ANSWER TO EVERYONE: its search is answered as
  // its saver's list answered it (services/saved-views.ts), so its count here,
  // its rows and its email audience agree for every role.
  const viewIds = useMemo(() => new Map(views.flatMap((v) => (v.searchIds ? [[v.id, new Set(v.searchIds)] as const] : []))), [views]);
  const evalOf = (v: ServerView): SearchEval => {
    const ids = viewIds.get(v.id);
    return ids ? { ids } : { readsPlace: v.searchReadsPlace };
  };
  const ownReadsPlace = shows("searchText");
  const answersAsOwn = (v: ServerView) => !v.searchIds && (v.filter.q.trim() === "" || v.filter.place != null || v.searchReadsPlace === ownReadsPlace);
  const activeView =
    allViews.find((v) => v.id === clickedViewId && fkey(v.filter) === activeKey) ?? allViews.find((v) => fkey(v.filter) === activeKey && answersAsOwn(v)) ?? null;
  const ev = activeView ? evalOf(activeView) : OWN_SEARCH;

  const rows = useMemo(() => {
    const list = people
      .filter((p) => matches(p, filters, !!openErasures[p.member.id], ev))
      .filter((p) => !dueOnly || !!openErasures[p.member.id]);
    return [...list].sort((a, b) => {
      if (sort.key === "surname") {
        const base = bySurname(a, b);
        return sort.dir === "asc" ? base : -base;
      }
      const base = compareMembers(sort.key, a.member, b.member, tiers);
      return sort.dir === "asc" ? base : -base;
    });
    // `openErasures` IS a dependency: it arrives from its own fetch a moment
    // after the list renders, and an open request is what keeps an archived
    // record visible. Without it here the memo never recomputes, so the rows
    // those requests belong to stay hidden and the due chip (§30) never appears.
    //
    // And so is `tiers`: `compareMembers` ranks the "type" column by a tier's
    // place in the canonical order and reads that order out of this prop. The
    // tiers and the people arrive in one `/api/members` payload, so `people`
    // changes in the same tick and hides the omission; naming it keeps the sort
    // correct the day the two stop arriving together.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `ev` changes with activeView's id
  }, [people, filters, sort, openErasures, dueOnly, tiers, activeView?.id, viewIds]);

  /** The headline's figures: the people in `rows`, so the number follows the
   *  view, the search and the filters. */
  const viewCensus = useMemo(() => censusOf(rows.map((p) => filterableOf(p))), [rows]);

  useEffect(() => {
    setPage(0);
  }, [filters, sort]);

  // The Map view honours the SAME facets/search as the list: a geocoded pin shows
  // only if its member passes the active filters (so "UKCP", "Opted in", a membership,
  // etc. re-plot the map live). Reuses the one `matches` predicate — map and list
  // can't disagree. Contacts aren't geocoded, so this is members-only by nature.
  const passingMemberIds = useMemo(() => {
    const s = new Set<string>();
    for (const p of people) if (matches(p, filters, !!openErasures[p.member.id], ev)) s.add(p.member.id);
    return s;
    // Same dependency as the list memo above, for the same reason — the map must
    // plot exactly the rows the list shows, and it would silently drop a record
    // with an open erasure request otherwise.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as the list memo
  }, [people, filters, openErasures, activeView?.id, viewIds]);
  const searchMapMembers = useMemo(
    () => (mapMembers ?? []).filter((m) => passingMemberIds.has(m.id)),
    [mapMembers, passingMemberIds],
  );

  // 🛑 A PLACE IS A FILTER, NOT A TEXT MATCH. The text is tried as people
  // first, and looked up as a place beside it (a role that reads addresses
  // only, as the map's gate). When nobody matches and it is a postcode or a UK
  // place, the place becomes the search (`filters.place`): the list, the map,
  // a view saved from either and its audience all test the same area. When
  // people match and it is a place too, "Search near Kendal instead" offers it.
  const searchQ = filters.q.trim();
  const [lookup, setLookup] = useState<{ q: string; place: PlaceFilter | null } | null>(null);
  // A saved view the user opened answers for itself until its text is edited.
  const viewOpen = activeView != null && activeView.id === clickedViewId;
  const wantsLookup = placeLookupWanted({ readsAddresses: showsMap, q: searchQ, placeSet: filters.place != null, viewOpen });
  useEffect(() => {
    if (!wantsLookup || lookup?.q === searchQ) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/members/map-place?q=${encodeURIComponent(searchQ)}`, { signal: ctl.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d: { place: PlaceFilter | null }) => setLookup({ q: searchQ, place: d.place }))
        .catch(() => {
          if (!ctl.signal.aborted) setLookup({ q: searchQ, place: null });
        });
    }, 350);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [wantsLookup, searchQ, lookup?.q]);
  const foundPlace = wantsLookup && lookup?.q === searchQ ? lookup.place : null;
  // Whether the text names anybody at all, ticks aside: a place is offered
  // beside people, and becomes the search only when it names nobody.
  const textFindsPeople = useMemo(
    () => searchQ !== "" && people.some((p) => matches(p, { ...EMPTY, q: searchQ }, !!openErasures[p.member.id], ev)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as the list memo
    [people, searchQ, openErasures, activeView?.id, viewIds],
  );
  const lookingUp = wantsLookup && lookup?.q !== searchQ && !textFindsPeople;
  useEffect(() => {
    if (foundPlace && !filters.place && !textFindsPeople) setFilters((f) => (f.q.trim() === foundPlace.q ? { ...f, place: foundPlace } : f));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setFilters is this render's
  }, [foundPlace, filters.place, textFindsPeople]);
  const placeOffer = foundPlace && !filters.place && textFindsPeople && offersPlace(searchQ, foundPlace.label) ? foundPlace : null;
  const visibleMapMembers = useMemo(() => (filters.place ? nearestFirst(filters.place, searchMapMembers) : searchMapMembers), [filters.place, searchMapMembers]);
  const placeCenter = useMemo(() => (filters.place ? { lat: filters.place.lat, lng: filters.place.lng } : null), [filters.place]);
  const peopleNoun = (n: number) => (n === 1 ? "person" : "people");
  // ONE LINE SAYS WHAT THE SEARCH FOUND, over the list and the map alike.
  const searchLine: ReactNode = lookingUp ? (
    <>Looking up {searchQ}…</>
  ) : filters.place ? (
    rows.length === 0 ? (
      <>No people near {filters.place.label}.</>
    ) : (
      <>
        <strong className="font-medium text-foreground">{rows.length}</strong> {peopleNoun(rows.length)} near {filters.place.label}
      </>
    )
  ) : view === "map" ? (
    visibleMapMembers.length === 0 ? (
      <>No people match.</>
    ) : (
      <>
        <strong className="font-medium text-foreground">{visibleMapMembers.length}</strong> {peopleNoun(visibleMapMembers.length)} on the map
      </>
    )
  ) : null;
  const searchLineEl =
    searchLine || placeOffer ? (
      <p className="m-0 text-ui-xs text-foreground-subtle print:hidden" aria-live="polite">
        {searchLine}
        {searchLine && placeOffer && " · "}
        {placeOffer && (
          <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => setFilters((f) => ({ ...f, place: placeOffer }))}>
            Search near {placeOffer.label} instead
          </button>
        )}
      </p>
    ) : null;

  // The UK nation group in the rail shows while the United Kingdom is ticked.
  const ukTicked = filters.countries.includes(UK_CANONICAL);

  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const startIdx = safePage * PAGE_SIZE;
  const pageRows = rows.slice(startIdx, startIdx + PAGE_SIZE);

  // Cap the list like the facets: first 10, then "More" — but always keep the
  // active view visible even when collapsed.
  const VIEW_LIMIT = 10;
  const viewsOverflow = allViews.length > VIEW_LIMIT;
  const shownViews =
    !viewsOverflow || viewsOpen
      ? allViews
      : [...allViews.slice(0, VIEW_LIMIT), ...allViews.slice(VIEW_LIMIT).filter((v) => fkey(v.filter) === activeKey)];
  const hiddenViews = allViews.length - shownViews.length;
  const hasFilters = activeKey !== fkey(EMPTY);
  // "Filtered" is the fallback when no saved view matches the current filters,
  // but an UNfiltered list matches no view either, and "Filtered" over the
  // complete list would assert something untrue of what's underneath it.
  const activeViewName = !hasFilters ? "Everyone" : (activeView?.name ?? "Filtered");

  // Built from the same `filters` the list filters by, so the caption can't drift
  // from the rows underneath it. The total is the headline's, widened by the
  // archived only when the filter asks for them: a sheet of the Archived view
  // must not read "165 of 560".
  const printTotal = filters.filing.includes("Archived") ? people.length : census.total;
  const printLines = [
    countLine(rows.length, printTotal, "person", "people"),
    ...filterSummary([
      { label: "Search", values: filters.q ? [`“${filters.q}”`] : [] },
      { label: "Status", values: filters.statuses },
      { label: "Applications", values: filters.approval.map((k) => FREE_YEAR_STAGE_LABEL[k as keyof typeof FREE_YEAR_STAGE_LABEL] ?? k) },
      { label: "Category", values: filters.categories },
      { label: PERSON_FACET_TITLE.spokeAt, values: filters.spokeAt.map((id) => spokeAtLabelFor(id)) },
      { label: PERSON_FACET_TITLE.donated, values: filters.donated },
      { label: PERSON_FACET_TITLE.committee, values: filters.committee.map((v) => YES_NO_LABEL[v] ?? v) },
      { label: PERSON_FACET_TITLE.newsletter, values: filters.newsletter.map((v) => YES_NO_LABEL[v] ?? v) },
      {
        label: PERSON_FACET_TITLE.attended,
        values: filters.attended.length ? [`${filters.attended.map((k) => ATTENDED_KIND_LABEL[k as keyof typeof ATTENDED_KIND_LABEL] ?? k).join(", ")}, ${(ATTENDED_WITHIN_LABEL[filters.attendedWithin] ?? filters.attendedWithin).toLowerCase()}`] : [],
      },
      { label: PERSON_FACET_TITLE.ukcp, values: filters.ukcp.map((v) => UKCP_STATUS_LABEL[v] ?? v) },
      { label: PERSON_FACET_TITLE.welcome, values: filters.welcome.map((v) => WELCOME_STATE_LABEL[v] ?? v) },
      { label: "Membership tier", values: filters.tiers.map((t) => tierNameForSlug(tiers, t)) },
      { label: "Renewal", values: filters.renewal },
      { label: "Find a therapist", values: filters.directory },
      { label: "Country", values: filters.countries },
      { label: "UK nation", values: filters.nations },
    ]),
  ];

  // Keyboard row-nav over the current page (↓/↑/↵/Esc). The highlight resets
  // when the filter signal or sort changes.
  const viewTab = useTabKeys(["list", "map"] as const, view, setView);
  const kbd = useRowKeyboard(view === "list" ? pageRows : [], { onEnter: (p) => navigate(p.href), query: filters.q, setQuery: setQ, resetKey: `${view}|${activeKey}|${sort.key}|${sort.dir}` });

  const viewCount = (v: ServerView) => {
    const e = evalOf(v);
    return people.filter((p) => matches(p, v.filter, !!openErasures[p.member.id], e)).length;
  };

  // Contextual facet count: how many people match the CURRENT filters with this
  // one dimension cleared, plus the given option. So each count reflects the
  // active view and moves as you filter — not a static total. (Clear the facet's
  // own dimension so its options still show what *adding* each would yield.)
  const facetCount = (clear: Partial<Filters>, opt: (p: Person) => boolean): number =>
    people.reduce((n, p) => (matches(p, { ...filters, ...clear }, !!openErasures[p.member.id], ev) && opt(p) ? n + 1 : n), 0);
  const selected = people.filter((p) => sel.has(p.key));
  const selectedNames = selected.map((p) => `${p.first[0] ?? ""}. ${p.last}`);


  // CSV of the current selection, built by the SERVER so the file and its audit
  // entry are one operation (admin/download.ts); a file assembled here would be
  // recorded only if the client chose to record it.
  const [exportError, setExportError] = useState<string | null>(null);
  // Bulk archive (design Rev B §37). Confirmed in a dialog rather than done on
  // the click, because filing 143 people away is not undoable in one action even
  // though each one is individually reversible.
  const [bulkArchiveOpen, setBulkArchiveOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);


  /**
   * Archive the selection, ONE REQUEST PER RECORD.
   *
   * Not a bulk endpoint, and that is deliberate: §28 keeps the destructive-shaped
   * routes single-record so no array form exists to be pointed at the wrong set.
   * Archiving is reversible per record, so a partial failure leaves a coherent
   * state — the ones that succeeded are filed, the rest are untouched, and the
   * count below says which.
   */
  const archiveSelected = async () => {
    setBulkBusy(true);
    setBulkError(null);
    const ids = [...sel];
    let done = 0;
    for (const id of ids) {
      try {
        const r = await fetch(`/api/members/${id}/filing`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "archive", reason: "Archived from People" }),
        });
        if (r.ok) done += 1;
      } catch {
        // Counted by omission below rather than aborting the run: stopping
        // half-way through would leave staff unsure which half.
      }
    }
    setBulkBusy(false);
    setBulkArchiveOpen(false);
    if (done < ids.length) setBulkError(`Archived ${done} of ${ids.length}. Try the rest again.`);
    setSel(new Set());
    onChanged?.();
  };
  const exportSelected = () => {
    setExportError(null);
    downloadCsv("/api/exports/people", { ids: [...sel] }).catch((e: unknown) =>
      setExportError(e instanceof Error ? e.message : "Export failed"),
    );
  };

  // Clicking a column header sorts by it; clicking the active column flips direction.
  const sortByCol = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  const SortHeader = ({ col, label, align = "left" }: { col: SortKey; label: string; align?: "left" | "right" }) => (
    <SortHead label={label} dir={sort.key === col ? sort.dir : null} onSort={() => sortByCol(col)} align={align} />
  );


  // 🛑 PEOPLE PASSES ITS TOOLS AS PART OF `sidebar`, AND EVERY OTHER LIST PASSES
  // THEM AS `tools`. That is deliberate, and it is here rather than in
  // ListLayout because the cause is People's CONTENT, not the layout.
  //
  // ListLayout's rule (tools stay visible, never behind the Filters disclosure;
  // docs/harbour-ia.md) is right: Emails has tools and no facets, so folding
  // tools into the disclosure would put a "Filters" control on a screen with no
  // filters. But People has SEVEN rail buttons where Events has one: always
  // visible at 390px they are ~750px of chrome before the first person, and the
  // design's mobile rail is "the desktop filter rail, folded into one line"
  // (screen-harbour-mobile-2.jsx), not a stack. At lg the rail is the same
  // either way.
  const sidebar = (
    <>

      {/* Then the FACETS, and the saved views that are made of them: everything
          that narrows the list. */}
      <div>
        <div className="kicker mb-2.5">Saved views</div>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {shownViews.map((v) => (
            <li key={v.id} className="group">
              {/* The name WRAPS rather than truncating: the rail is narrow, and a
                  truncated name puts its count against the ellipsis and cuts off its
                  "shared" tag. Baseline-aligned so the count sits on the first line.
                  The name's button is the row's 44px unless the pointer is a mouse.
                  The delete × waits for hover only with a mouse: a finger has no
                  hover, so on touch it always shows, at 44px. */}
              <div
                className={`flex items-baseline justify-between rounded border-l-2 px-2.5 py-0 text-ui-sm pointer-fine:py-1.5 ${
                  v.id === activeView?.id
                    ? "border-primary bg-selected font-medium text-foreground"
                    : "border-transparent text-foreground-muted hover:bg-hover"
                }`}
              >
                <button type="button" className="min-h-11 min-w-0 flex-1 break-words text-left pointer-fine:min-h-auto" onClick={() => applyView(v)}>
                  {v.name}
                  {v.scope === "shared" && <span className="kicker ml-1.5 whitespace-nowrap">shared</span>}
                </button>
                <span className="mono ml-2 shrink-0 text-ui-xs text-foreground-subtle">{viewCount(v)}</span>
                {v.mine && (
                  <button
                    type="button"
                    className="mono ml-1.5 min-h-11 min-w-11 px-1 text-ui-sm text-foreground-subtle hover:text-primary focus-visible:text-primary pointer-fine:min-h-0 pointer-fine:min-w-0 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100"
                    onClick={() => removeView(v.id)}
                    aria-label={`Delete ${v.name}`}
                  >
                    ×
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
        {viewsOverflow && (
          <button type="button" onClick={() => setViewsOpen((v) => !v)} className="mt-0 min-h-11 text-ui-xs text-primary hover:underline pointer-fine:mt-1.5 pointer-fine:min-h-auto" aria-expanded={viewsOpen}>
            {viewsOpen ? "Less" : `More${hiddenViews > 0 ? ` (${hiddenViews})` : ""}`}
          </button>
        )}
        {naming ? (
          <div className="mt-2 flex gap-1.5">
            <input
              ref={nameInputRef}
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveView();
                else if (e.key === "Escape") {
                  setNaming(false);
                  setDraftName("");
                }
              }}
              placeholder="View name…"
              className="field flex-1 py-1.5 text-ui-xs"
            />
            <button type="button" onClick={saveView} className="btn btn-primary px-2.5 py-1.5 text-ui-xs">
              Save
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setNaming(true)}
            className="btn btn-ghost mt-2.5 w-full px-2.5 py-1.5 text-ui-xs"
          >
            + Save current as view
          </button>
        )}
        {viewsError && (
          <p role="alert" className="mt-2 text-ui-xs text-danger">
            {viewsError}
          </p>
        )}
      </div>

      <hr />
      {/* One Category facet: member, event attendee, non-member. Each facet
          below is drawn only where the role's rows carry its field (`shows`). */}
      {shows("status") && <FacetGroup
        title="Category"
        items={[
          { id: "member", label: `${ORG_SHORT_NAME} member`, checked: filters.categories.includes("member"), count: facetCount({ categories: [] }, (p) => isMembershipStatus(p.member.status)), onToggle: () => toggleCategory("member") },
          { id: "event_attendee", label: "Event attendee", checked: filters.categories.includes("event_attendee"), count: facetCount({ categories: [] }, (p) => p.member.status === "Event attendee"), onToggle: () => toggleCategory("event_attendee") },
          { id: "non_member", label: "Non-member", checked: filters.categories.includes("non_member"), count: facetCount({ categories: [] }, (p) => p.member.status === "Non-member"), onToggle: () => toggleCategory("non_member") },
        ]}
      />}
      {/* 🛑 THE PERSON FACETS. Each reads a real record (the speaker links and
          accepted proposals, the donations, the committee, the consent record)
          through services/people-facets.ts, so none of them can go stale the
          way a hand-set label does. Never reintroduce a free label list here. */}
      {/* Every event with a speaker tagged, so it grows with each one: a
          search inside the group finds an event the cap has hidden. */}
      {shows("spokeAt") && <FacetGroup
        title={PERSON_FACET_TITLE.spokeAt}
        search="Find an event"
        items={spokeAtOptions.map((e) => ({
          id: e.id,
          label: e.label,
          checked: filters.spokeAt.includes(e.id),
          count: facetCount({ spokeAt: [] }, (p) => (p.member.spokeAt ?? []).includes(e.id)),
          onToggle: () => toggleSpokeAt(e.id),
        }))}
      />}
      {/* A KIND of event and a period, never a list of events: there will be
          hundreds. The period is a choice rather than ticks because the periods
          nest, and it goes with the last tick (docs/facets.md rule 8). */}
      {shows("lastAttended") && <FacetGroup
        title={PERSON_FACET_TITLE.attended}
        items={ATTENDED_KINDS.map((k) => ({
          id: k,
          label: ATTENDED_KIND_LABEL[k],
          checked: filters.attended.includes(k),
          count: facetCount({ attended: [k] }, () => true),
          onToggle: () => toggleAttended(k),
        }))}
        footer={
          filters.attended.length > 0 && (
            <select
              aria-label="Attended when"
              value={filters.attendedWithin}
              onChange={(e) => setAttendedWithin(e.target.value)}
              className={`${inputRowCls} mt-1.5 text-ui-xs`}
            >
              {ATTENDED_WITHIN.map((w) => (
                <option key={w} value={w}>
                  {ATTENDED_WITHIN_LABEL[w]}
                </option>
              ))}
            </select>
          )
        }
      />}
      {shows("donatedYears") && <FacetGroup
        title={PERSON_FACET_TITLE.donated}
        items={donatedYears.map((y) => ({
          id: y,
          label: y,
          checked: filters.donated.includes(y),
          count: facetCount({ donated: [] }, (p) => (p.member.donatedYears ?? []).includes(y)),
          onToggle: () => toggleDonated(y),
        }))}
      />}
      {shows("onCommittee") && <FacetGroup
        title={PERSON_FACET_TITLE.committee}
        items={[YES, NO].map((v) => ({
          id: v,
          label: YES_NO_LABEL[v] ?? v,
          checked: filters.committee.includes(v),
          count: facetCount({ committee: [] }, (p) => p.member.onCommittee === (v === YES)),
          onToggle: () => toggleCommittee(v),
        }))}
      />}
      {shows("newsletter") && <FacetGroup
        title={PERSON_FACET_TITLE.newsletter}
        items={[YES, NO].map((v) => ({
          id: v,
          label: YES_NO_LABEL[v] ?? v,
          checked: filters.newsletter.includes(v),
          count: facetCount({ newsletter: [] }, (p) => p.member.newsletter === (v === YES)),
          onToggle: () => toggleNewsletter(v),
        }))}
      />}
      {/* Status, as a facet you can actually tick. See the note on Filters.
          MEMBERSHIP statuses only: "Event attendee" and "Non-member" are also
          statuses in the data, but Category already offers those two, and two
          facets meaning the same thing is its own kind of confusion. */}
      {/* FILING sits above Status because it answers the coarser question —
          is this record in play at all — and because archived is hidden by
          default, so the control that reveals them must be easy to find.
          NEVER render this as a second chip beside the membership status on a
          row: two chips side by side read as a hierarchy between two facts
          that are simply about different things (§33). */}
      {/* Current and Former are the membership status put another way; Archived
          is the filing state, Record history's (lib/people-list.ts). A role that
          cannot read it is sent no archived rows, so it gets no Archived tick. */}
      {shows("status") && <FacetGroup
        title="Filing"
        items={FILING_BUCKETS.filter((b) => b !== "Archived" || shows("filingState")).map((b) => ({
          id: b,
          // FILING_LABEL, never the bucket itself: the token stays "Lapsed"
          // because it is stored in saved_views.filter, while staff read
          // "Former member" — the same phrase as the Status facet below.
          label: FILING_LABEL[b],
          title: FILING_HINT[b],
          checked: filters.filing.includes(b),
          // Counted against ALL people rather than the current result set, so
          // "Archived 165" is visible even while archived rows are hidden —
          // otherwise the way to find them is a control reading zero.
          count: people.reduce((n, p) => (bucketOf(p) === b ? n + 1 : n), 0),
          onToggle: () => toggleFiling(b),
        }))}
      />}

      {/* 🛑 ITS OWN GROUP, NOT A STATUS. These people read "Pending" on the
          Status facet exactly as an unpaid join does; the difference is that
          the OFFICE is what they are waiting for, which is a second fact and the
          only one that makes a queue. Hidden when the queue is empty rather than
          rendered as a nought: a control reading zero is a control that has to
          be explained.

          🛑 AND `workQueue`, WHICH IS WHAT MAKES ONE APPLICANT VISIBLE. The
          house ≤1 rule would hide this group whenever exactly one of the two
          stages has anybody in it, which is the ordinary case, so the
          membership secretary's own queue would get harder to find the shorter
          it is. The rule's reason ("nothing to choose between") is an argument
          about filtering; this group is not for filtering, it is for noticing.
          Zero still hides it. See facetGroupRenders in src/lib/facets.ts and
          docs/facets.md rule 3. */}
      {shows("freeYearStage") && <FacetGroup
        workQueue
        title="Applications"
        items={FREE_YEAR_WAITS.map((stage) => ({
          id: stage,
          label: FREE_YEAR_STAGE_LABEL[stage],
          checked: filters.approval.includes(stage),
          count: facetCount({ approval: [] }, (p) => p.member.freeYearStage === stage),
          onToggle: () => toggleApproval(stage),
        }))}
      />}

      {shows("status") && <FacetGroup
        title="Status"
        items={MEMBERSHIP_STATUSES.map((st) => ({
          id: st,
          label: st,
          checked: filters.statuses.includes(st),
          count: facetCount({ statuses: [] }, (p) => p.member.status === st),
          onToggle: () => toggleStatus(st),
        }))}
      />}
      {/* One row per tier IN THE DATABASE, so a tier added on People → Set
          membership tiers is filterable the moment it exists.

          🛑 "MEMBERSHIP TIER", NOT "MEMBERSHIP", because two screens count two
          populations and the bare word would make them look like one question.
          These counts are every person whose membership names the tier, former
          members included, which is the point of a rail you find a lapsed
          student from, and which the Status facet directly above narrows. The
          Membership tiers screen's column counts CURRENT members only and is
          headed so. The count here and the filter it applies are the same
          predicate, which is the rule that matters (docs/facets.md).

          🛑 SO THIS COUNTS THE TIER ALONE: the one tier count that does not ask
          `liveMembership(now)`, and it is deliberate. Every other tier figure in
          Harbour counts current members; narrowing this one to match them would
          read as consistency and would take away the only way the office has of
          finding a lapsed student from the rail. It is a FILTER, not a headcount: the
          Status facet directly above is where "current" gets asked. Named as an
          exception in tests/unit/membership-check-chokepoint.test.ts, which
          looks for the words TIER ALONE, so a session tidying the predicate into
          every tier count has to read this first. */}
      {shows("tier") && <FacetGroup
        title="Membership tier"
        items={tiers.map((t) => ({
          id: t.slug,
          label: t.name,
          checked: filters.tiers.includes(t.slug),
          count: facetCount({ tiers: [] }, (p) => p.member?.tier === t.slug),
          onToggle: () => toggleTier(t.slug),
        }))}
      />}
      {/* Renewal outstanding reads where the renewal has got to, which the Emails
          admin's audience does not reach: it gets Registered and Not
          registered only. Nobody gets it while the UKCP renewals switch
          hides renewals (lib/ukcp-renewals.ts). */}
      {shows("ukcpRegistered") && <FacetGroup
        title={PERSON_FACET_TITLE.ukcp}
        items={UKCP_STATUSES.filter((v) => v !== "renewal_outstanding" || (shows("ukcpRenewalOutstanding") && me.ukcpRenewals)).map((v) => ({
          id: v,
          label: UKCP_STATUS_LABEL[v] ?? v,
          checked: filters.ukcp.includes(v),
          count: facetCount({ ukcp: [v] }, () => true),
          onToggle: () => toggleUkcp(v),
        }))}
      />}
      {/* Who was sent the welcome, and whether they have set up. Drawn once
          somebody has been sent it. */}
      {shows("welcome") && <FacetGroup
        title={PERSON_FACET_TITLE.welcome}
        // A work queue: one person not set up is the interesting number.
        workQueue
        items={WELCOME_STATES.map((v) => ({
          id: v,
          label: WELCOME_STATE_LABEL[v] ?? v,
          checked: filters.welcome.includes(v),
          count: facetCount({ welcome: [v] }, () => true),
          onToggle: () => toggleWelcome(v),
        }))}
      />}
      {shows("renewal") && <FacetGroup
        title="Renewal"
        items={RENEWALS.map((r) => ({
          id: r,
          label: r === "Auto" ? "Auto-renewing" : "Manual",
          checked: filters.renewal.includes(r),
          count: facetCount({ renewal: [] }, (p) => p.member?.renewal === r),
          onToggle: () => toggleRenewal(r),
        }))}
      />}
      {/* Country: long tail, so the shared FACET_LIMIT "More (N)" cap does the
          work rather than a bespoke list (docs/facets.md). The value is where
          the address PLACED the member, else what they typed: the same answer
          the map gives (lib/placed-country.ts). */}
      {shows("country") && <FacetGroup
        title="Country"
        items={[
          ...countryOptions.map((c) => ({
            id: c,
            label: c,
            checked: filters.countries.includes(c),
            count: facetCount({ countries: [] }, (p) => countryOf(p) === c),
            // Unticking the UK takes its nation group away, so its ticks go
            // with it: a filter you cannot see is a filter you cannot clear.
            onToggle: () =>
              setFilters((f) => {
                const countries = toggleIn(f.countries, c);
                return { ...f, countries, nations: c === UK_CANONICAL && !countries.includes(UK_CANONICAL) ? [] : f.nations };
              }),
          })),
          // "Not placed": a postcode or town that is not on the map, in the
          // same group as the countries because it is the same question
          // asked the other way round. The secretary filters to them here,
          // and reads WHY on "Addresses that could not be placed". Zero
          // hides it, like any option; it lives in `countries` so a saved
          // view and a drill link carry it unchanged. Where the home address
          // placed somebody, so only for a role that reads the address.
          ...(shows("unplaced")
            ? [
                {
                  id: NOT_PLACED,
                  label: NOT_PLACED,
                  checked: filters.countries.includes(NOT_PLACED),
                  count: facetCount({ countries: [] }, (p) => p.member?.unplaced === true),
                  onToggle: () => setFilters((f) => ({ ...f, countries: toggleIn(f.countries, NOT_PLACED) })),
                },
              ]
            : []),
        ]}
      />}
      {/* UK nation — a DEPENDENT group, offered only while the United Kingdom is
          ticked, because outside the UK there is no nation to ask about.
          England / Scotland / Wales / Northern Ireland as the postcode service
          said, and "No postcode" for a UK member nothing could place in one.
          Counts and filters exactly like every other group: the count is what
          ticking the option would yield with this dimension cleared, over the
          UK members the Country tick has already narrowed to. */}
      {ukTicked && shows("nation") && (
        <FacetGroup
          title="UK nation"
          items={NATION_BUCKETS.map((n) => ({
            id: n,
            label: n,
            checked: filters.nations.includes(n),
            count: facetCount({ nations: [] }, (p) => countryOf(p) === UK_CANONICAL && nationOf(p) === n),
            onToggle: () => setFilters((f) => ({ ...f, nations: toggleIn(f.nations, n) })),
          }))}
        />
      )}
      {/* Directory-listing opt-in (members only). */}
      {shows("directoryOptIn") && <FacetGroup
        title="Find a therapist listing"
        items={[
          { id: "in", label: "Opted in", checked: filters.directory.includes("Opted in"), count: facetCount({ directory: [] }, (p) => p.member?.directoryOptIn === true), onToggle: () => toggleDirectory("Opted in") },
          { id: "out", label: "Not opted in", checked: filters.directory.includes("Not opted in"), count: facetCount({ directory: [] }, (p) => p.member?.directoryOptIn === false), onToggle: () => toggleDirectory("Not opted in") },
        ]}
      />}
    </>
  );

  return (
    <ListLayout
      tools={
        <>
          <PeopleSidebar dupCount={dupCount} addFromLg />
          <hr />
        </>
      }
      toolsFold
      sidebar={sidebar}
      sheet={{ active: Object.values(filters).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0), count: rows.length, noun: ["person", "people"], onClear: clearFilters }}
    >

        <div className="flex flex-col gap-3 border-b border-border px-7 py-5 sm:flex-row sm:items-end sm:justify-between print:hidden">
          <div>
            <div className="kicker">People / {activeViewName}</div>
            {/* 🛑 THE HEADING COUNTS THE ROWS THE LIST SHOWS, under the view, the
                search and the filters: Active members reads its own number, not
                Everyone's. The parts describe that same set and add
                up to it; a part of nothing is left out. Archived people are out of
                the list by default (§29, lib/people-filter.ts `isInPeople`), so out
                of the number unless a filter or an open erasure request brings
                them in. */}
            <h1 className="mt-1 text-ui-page font-semibold">
              {viewCensus.total} {viewCensus.total === 1 ? "person" : "people"}{" "}
              <span className="font-sans text-ui font-normal text-foreground-subtle">
                {viewCensus.current > 0 && <> · {viewCensus.current} current</>}
                {viewCensus.former > 0 && <> · {viewCensus.former} former members</>}
                {viewCensus.archived > 0 && <> · {viewCensus.archived} archived</>}
                {/* AND THE PEOPLE WITH NO MEMBERSHIP AT ALL (speakers, subscribers,
                    bookers, staff logins), so the parts add up to the number. */}
                {viewCensus.noMembership > 0 && <> · {viewCensus.noMembership} with no membership</>}
              </span>
            </h1>
            {/* OUTSTANDING ERASURE REQUESTS, on the screen staff open every day.
                §30 puts a due chip on the row, and that only helps somebody who
                happens to be looking at that person, in a list of a thousand,
                for a one-month statutory deadline the Society has no DPO to
                own. So the count comes to them. Clicking it narrows the list to
                exactly those records, so the number and what you get are the
                same set by construction. Absent entirely when there is nothing
                outstanding: a permanent "0 due" is noise that teaches people to
                stop reading the line. */}
            {dueCounts.open > 0 && (
              <button
                type="button"
                onClick={() =>
                  setDueOnly((v) => {
                    // Turning it ON clears the facets: the chip's promise is that
                    // the number and what you get are the same set, and an active
                    // filter would quietly break that ("2 due", click, one row).
                    if (!v) setFilters(EMPTY);
                    return !v;
                  })
                }
                aria-pressed={dueOnly}
                className={`mt-1.5 inline-flex items-center gap-2 rounded px-2 py-1 text-ui-sm ${dueOnly ? "bg-recessed" : ""} hover:bg-hover`}
              >
                <span className={`tag ${dueCounts.overdue > 0 ? "tag-bad" : "tag-warn"}`}>
                  {dueCounts.open} erasure {dueCounts.open === 1 ? "request" : "requests"} due
                  {dueCounts.overdue > 0 ? `, ${dueCounts.overdue} overdue` : ""}
                </span>
                <span className="text-ui-xs text-foreground-subtle">{dueOnly ? "Showing them — click to see everyone" : "Show them"}</span>
              </button>
            )}
            {unattachedErasures.length > 0 && (
              // These have no record left to open, so the obligation is settled
              // here or nowhere.
              <div className="mt-1.5 rounded border border-subtle p-2">
                <p className="text-ui-xs text-foreground-subtle">
                  {unattachedErasures.length === 1 ? "One request has" : `${unattachedErasures.length} requests have`} been carried out — the record is erased — but{" "}
                  {unattachedErasures.length === 1 ? "it is" : "they are"} not recorded as completed.
                </p>
                <ul className="mt-1.5 flex flex-col gap-1">
                  {unattachedErasures.map((r) => (
                    <li key={r.id} className="flex items-center gap-2 text-ui-sm">
                      <span className={`tag ${(r.daysLeft ?? 0) < 0 ? "tag-bad" : "tag-warn"}`}>{r.personLabel}</span>
                      <span className="text-ui-xs text-foreground-subtle">
                        due {shortDate(new Date(r.dueAt))}
                        {(r.daysLeft ?? 0) < 0 ? ", overdue" : ""}
                      </span>
                      <button type="button" className="btn btn-ghost px-2 py-1 text-ui-xs" onClick={() => void dischargeRequest(r.id, r.personLabel)}>
                        Record as completed
                      </button>
                    </li>
                  ))}
                </ul>
                {dischargeError && (
                  <p role="alert" className="mt-1.5 text-ui-xs text-danger">
                    {dischargeError}
                  </p>
                )}
              </div>
            )}
          </div>
          {/* Below lg the rail's tools are folded behind "Tools", so the commonest
              one sits here, where Emails, Events and Pages put theirs. */}
          <div className="flex gap-2 max-sm:[&>*]:flex-1 print:hidden">
            {roleCan(role, "people", "write") && (
              <Link to="/people/new" className="btn btn-primary px-3 py-1.5 text-ui-xs no-underline lg:hidden">
                Add person
              </Link>
            )}
            <PrintButton />
          </div>
        </div>
                <PrintCaption title={`People — ${activeViewName}`} lines={printLines} />

        {/* Search persists across List and Map — both run through the same `matches`
            predicate, so the map re-plots live as you type (and facets apply too). */}
        <div className="print:hidden">
        <ListSearchBar
          value={filters.q}
          onChange={setQ}
          onKeyDown={kbd.onSearchKey}
          label={view === "map" ? "Filter the map" : "Filter people"}
          placeholder={shows("searchText") ? "⌕  Name, email, town or postcode…" : "⌕  Filter by name or email…"}
          hasFilters={hasFilters}
          onClearFilters={clearFilters}
        >
          {/* List ⇄ Map view toggle — sits at the right of the search row. The
              map is where home addresses placed people (row 2), so only for a
              role that reads them (`seesMap`). */}
          {showsMap && <div className="inline-flex shrink-0 rounded border border-border p-0.5" role="tablist" aria-label="View">
            {(["list", "map"] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                {...viewTab(v)}
                // 44px (§61): this is the only route to the map on a phone.
                // A TAB, SET AS ONE: sentence case at 14px, the chosen one in
                // 600, like HarbourTabs. Never kicker capitals: a control is
                // not a kicker (ds/typography.html, "Uppercase").
                className={`inline-flex min-h-11 items-center gap-1.5 rounded px-3 py-1 text-[14px] ${view === v ? "bg-recessed font-semibold text-foreground" : "text-foreground-subtle hover:text-foreground"}`}
              >
                <span aria-hidden="true">{v === "list" ? "☰" : "⌖"}</span>
                {v === "list" ? "List" : "Map"}
              </button>
            ))}
          </div>}
        </ListSearchBar>
        </div>

        {view === "map" && showsMap ? (
          <div className="p-5">
            {mapError ? (
              <div className="rounded border border-border bg-accent px-[18px] py-3 text-ui-sm text-foreground">
                Couldn’t load the map: {mapError}.
              </div>
            ) : mapMembers === null ? (
              <div className="py-16 text-center text-ui-sm text-foreground-subtle">Loading the map…</div>
            ) : (
              <>
                <div className="mb-3 shrink-0">{searchLineEl}</div>
                <Suspense fallback={<div className="py-16 text-center text-ui-sm text-foreground-subtle">Loading the map…</div>}>
                  {/* Plain <a> full-nav (not react-router), so include the /admin basename.
                      Fixed to ~viewport height; the long member list scrolls inside it. */}
                  <DirectoryExplore
                    members={visibleMapMembers}
                    center={placeCenter}
                    radiusMiles={filters.place?.radiusMiles ?? null}
                    fitBox={filters.place?.radiusMiles == null ? (filters.place?.box ?? null) : null}
                    emptyText={null}
                    noun={PEOPLE_NOUN}
                    hrefFor={(m) => `/admin/people/${m.id}`}
                    heightClass="lg:h-[calc(100dvh-13rem)] lg:min-h-[420px]"
                    syncToViewport
                    basemap={basemap}
                  />
                </Suspense>
              </>
            )}
          </div>
        ) : (
        <>
        {searchLineEl && <div className="px-4 pt-3 lg:px-7">{searchLineEl}</div>}
        {/* Bulk actions are export and archive. Emailing a set of people
            happens in one place: Emails, new campaign to a saved view. */}
        <Dialog
          open={bulkArchiveOpen}
          onClose={() => setBulkArchiveOpen(false)}
          size="confirm"
          title={`Archive ${sel.size} ${sel.size === 1 ? "record" : "records"}?`}
          consequence="No Find a therapist listing, no mailings, no sign-in. The records are kept."
          auditLine={me?.name ? `Recorded in Activity as ${me.name}` : "Recorded in Activity"}
          actions={
            <>
              <button type="button" className="btn btn-primary" disabled={bulkBusy} onClick={() => void archiveSelected()}>
                {bulkBusy ? "Archiving…" : `Archive ${sel.size}`}
              </button>
              <button type="button" className="btn btn-ghost" disabled={bulkBusy} onClick={() => setBulkArchiveOpen(false)}>
                {sel.size === 1 ? "Keep it" : "Keep them"}
              </button>
            </>
          }
        >
          {/* NOT a destructive dialog, and it should not dress as one — no name
              gate, no coral button. Archiving is reversible per record; the
              confirmation exists because doing it to 143 people at once is not
              reversible in one action, not because the action is dangerous. */}
          <p className="m-0 text-ui-sm leading-relaxed">
            Nothing is deleted. Each record can be reinstated one at a time — though reinstating brings back the record
            and nothing else: the Find a therapist listing and any mailing subscriptions stay off.
          </p>
          <p className="mt-3 mb-0 text-ui-sm leading-relaxed text-foreground-subtle">{selectedNames.slice(0, 8).join(", ")}{sel.size > 8 ? `, and ${sel.size - 8} more` : ""}</p>
        </Dialog>

        <BulkBar
          count={sel.size}
          onClear={() => setSel(new Set())}
          summary={`${selectedNames.slice(0, 6).join(", ")}${sel.size > 6 ? "…" : ""}`}
        >
          {canExport && <BulkBtn onClick={exportSelected}>Export CSV</BulkBtn>}
          {/* ARCHIVE, AND NOTHING MORE DESTRUCTIVE THAN THAT (design Rev B §28,
              §37). Selecting 143 people is useful for filing and for a CSV; it is
              never useful for deletion. There is no bulk erase here, in any
              screen, for any set — and the API has no array form either, so this
              is not the only thing standing between a mis-click and 143 deleted
              records. */}
          {canArchive && (
            <BulkBtn onClick={() => setBulkArchiveOpen(true)} disabled={bulkBusy}>
              {bulkBusy ? "Archiving…" : "Archive…"}
            </BulkBtn>
          )}
          {/* A failed export must say so — silently producing no file looks like a
              dead button, and the person walks away thinking they have the data. */}
          {exportError && <span className="text-ui-xs text-[var(--chrome-danger)]">{exportError}</span>}
          {bulkError && <span className="text-ui-xs text-[var(--chrome-danger)]">{bulkError}</span>}
          <span className="text-ui-xs text-[var(--chrome-dim)]">Nothing on this bar erases anyone.</span>
        </BulkBar>

        {/* ── The phone list (§91) ────────────────────────────────────────
            Rate, Renews and Member for are the three figures; the avatar is
            decoration and does not come across. The ERASURE CHIP rides on the
            title, the way the Live tag does on an event: it is a statutory
            deadline with a date on it, and dropping it below `lg` would hide
            the one thing on this screen the Society is actually on the hook
            for (§30).

            🛑 THE CARD CARRIES A SELECTION CHECKBOX, so bulk export and
            archive work below `lg`. It is an opt-in slot on `StackedCard`, not
            a screen mode: design drew `adm-mobile-select` (a Select toggle
            with a pinned bar), but the bar is already sticky at every width,
            so a mode would add a state to learn in front of an affordance that
            can simply be there. */}
        <StackedCards>
          {pageRows.map((p, i) => {
            const erasure = openErasures[p.member.id];
            return (
              <StackedCard
                key={p.key}
                to={p.href}
                active={kbd.isActive(i)}
                elRef={kbd.rowRef(i)}
                // Selecting is for the bulk bar, so only where it can do something.
                select={
                  canSelect
                    ? {
                        checked: sel.has(p.key),
                        onChange: () => toggleSel(p.key),
                        label: `Select ${p.name}`,
                      }
                    : undefined
                }
                kicker={kickerOf(p, sort.key, tiers)}
                title={
                  <>
                    {p.name}
                    {erasure && (
                      <span className={`tag ml-2 align-middle ${(erasure.daysLeft ?? 0) < 0 ? "tag-bad" : "tag-warn"}`}>
                        {(erasure.daysLeft ?? 0) < 0 ? `Erasure overdue by ${Math.abs(erasure.daysLeft ?? 0)} days` : `Erasure due in ${erasure.daysLeft} days`}
                      </span>
                    )}
                  </>
                }
                qualifiers={[p.email ?? "no email", ...(p.member.locality ? [p.member.locality] : []), ...(filters.welcome.length && p.member.welcome ? [welcomeLine(p.member.welcome)] : [])]}
                // 🛑 NO FIGURES ROW FOR SOMEBODY WITH NO MEMBERSHIP. All three
                // figures are membership facts, so a non-member (a partner
                // organisation, an event attendee) would get a rule with "— — —"
                // under three labels, a row of furniture saying nothing. Same
                // guard as the empty qualifier in StackedCard: a slot with no
                // value is not rendered. Their status tag still says what they are.
                figures={
                  p.member.tier && showsFullColumns
                    ? [
                        { value: p.member.tierPricePennies != null ? tierPrice(p.member.tierPricePennies) : "—", label: "Rate" },
                        // Per-row, so the card can say the true word for this
                        // person (the /account precedent) — the table header
                        // above says "Renews / ends" only because it cannot vary.
                        { value: p.member.renews || "—", label: p.member.ends ? "Ends" : "Renews" },
                        { value: tenure(p.member.memberYears) || "—", label: "Member for" },
                      ]
                    : []
                }
                status={
                  <span className="flex flex-wrap justify-end gap-1">
                    <StatusTag s={p.member.status} freeYearStage={p.member.freeYearStage} />
                    {p.member.filingState === "archived" && <ArchivedTag />}
                  </span>
                }
              />
            );
          })}
        </StackedCards>

        {/* `print:block` — paper gets the table, whatever the sheet width makes
            `lg:` resolve to. See StackedCards. */}
        <div className="hidden overflow-x-auto lg:block print:block">
          <div className="min-w-[760px] print:min-w-0">
            <div className={`${COLS} mx-7 border-b border-border py-0 pointer-fine:py-2.5`}>
              <span aria-hidden></span>
              <SortHeader col="surname" label="Person" />
              <SortHeader col="type" label="Type" />
              {showsFullColumns && <SortHeader col="rate" label="Rate" align="right" />}
              {showsFullColumns && <SortHeader col="renews" label="Renews / ends" />}
              <SortHeader col="status" label="Status" />
              {showsFullColumns && <SortHeader col="tenure" label="Member for" />}
            </div>
            {pageRows.map((p, i) => (
              // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the name link inside is the keyboard's and the screen reader's way in; the row click is a mouse convenience
              <div
                key={p.key}
                data-row
                ref={kbd.rowRef(i)}
                // The whole row opens the record on a click; the keyboard and a
                // screen reader open it by the name, a real link. NOT a
                // role="button" row: that would hold the selection checkbox, and
                // one control inside another is announced as neither.
                onClick={() => navigate(p.href)}
                aria-current={kbd.isActive(i) || undefined}
                className={`group ${COLS} cursor-pointer mx-7 border-b border-border py-3 text-ui-sm transition-colors has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-inset has-[a:focus-visible]:ring-primary ${
                  kbd.isActive(i) ? ROW_HIGHLIGHT : ""
                } ${sel.has(p.key) ? "bg-accent" : "hover:bg-hover"}`}
              >
                {/* print:invisible, NOT print:hidden: this is a GRID item, and
                    display:none drops its track, shifting every later cell one
                    column left, so names would land in the 28px checkbox column. */}
                {canSelect ? (
                  <input
                    type="checkbox"
                    checked={sel.has(p.key)}
                    onChange={() => toggleSel(p.key)}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={`Select ${p.name}`}
                    className="print:invisible"
                  />
                ) : (
                  <span aria-hidden />
                )}
                <div className="flex min-w-0 items-center gap-2.5">
                  {p.member?.hasPhoto ? (
                    <img src={`/api/members/${p.member.id}/photo`} alt="" className="h-7 w-7 shrink-0 rounded-full object-cover print:hidden" />
                  ) : (
                    <span
                      className="flex h-7 w-7 shrink-0 select-none items-center justify-center rounded-full font-serif text-ui-xs font-semibold print:hidden"
                      style={{ background: avatarColors(p.member.id).bg, color: avatarColors(p.member.id).fg }}
                    >
                      {initialsFromName(p.member.name)}
                    </span>
                  )}
                  <span className="min-w-0">
                    <Link
                      to={p.href}
                      // The row's own click already navigates.
                      onClick={(e) => e.stopPropagation()}
                      // Tabbing onto a row syncs the arrow-nav highlight to it, so the
                      // highlight and DOM focus never land on two different rows.
                      onFocus={() => kbd.setHi(i)}
                      className="block truncate text-ui font-semibold text-foreground no-underline focus:outline-none group-hover:text-primary"
                    >
                      {p.name}
                    </Link>
                    <span className="mono block truncate text-ui-xs text-foreground-subtle">
                      {p.email ?? "no email"}
                      {/* Where they are, for a role that reads it: why a place
                          search matched them. */}
                      {p.member.locality && <span className="font-sans"> · {p.member.locality}</span>}
                    </span>
                    {/* While Welcome email is ticked: when it went, and when
                        they were reminded. */}
                    {filters.welcome.length > 0 && p.member.welcome && <span className="block text-ui-xs text-foreground-muted">{welcomeLine(p.member.welcome)}</span>}
                    {/* THE DUE CHIP (design Rev B §30). It sits under the name
                        rather than beside the status tag, because filing state
                        and membership state must never read as two chips side by
                        side (§33) — and because this is not a state at all, it is
                        an outstanding obligation with a date on it.
                        Overdue is called out separately: a deadline the Society
                        has already missed is a different thing from one coming
                        up, and "in -3 days" is not a sentence. */}
                    {openErasures[p.member.id] && (
                      <span
                        className={`tag mt-1 inline-block ${(openErasures[p.member.id]!.daysLeft ?? 0) < 0 ? "tag-bad" : "tag-warn"}`}
                        title={`Erasure request due ${longDate(new Date(openErasures[p.member.id]!.dueAt))}`}
                      >
                        {(openErasures[p.member.id]!.daysLeft ?? 0) < 0
                          ? `Erasure overdue by ${Math.abs(openErasures[p.member.id]!.daysLeft ?? 0)} days`
                          : `Erasure due in ${openErasures[p.member.id]!.daysLeft} days`}
                      </span>
                    )}
                  </span>
                </div>
                {/* The tier's own NAME, "Student member", not a code: the same word
                    the tiers screen, the facet, the report and both CSVs use, so
                    nobody has to translate between them. */}
                {p.member.tier ? (
                  <span className="text-ui-xs text-foreground-muted">{p.member.tierName ?? tierNameForSlug(tiers, p.member.tier)}</span>
                ) : (
                  <span />
                )}
                {showsFullColumns && <span className="mono text-right text-ui-xs">{p.member.tierPricePennies != null ? tierPrice(p.member.tierPricePennies) : "—"}</span>}
                {showsFullColumns && <span className="text-ui-sm">{p.member.renews || "—"}</span>}
                <span className="flex flex-wrap items-center gap-1">
                  <StatusTag s={p.member.status} freeYearStage={p.member.freeYearStage} />
                  {/* Archived rows are hidden until the facet is ticked, so when
                      one IS on screen it must say why it is there — otherwise it
                      reads as an ordinary former member. */}
                  {p.member.filingState === "archived" && <ArchivedTag />}
                </span>
                {showsFullColumns && <span className="text-ui-xs text-foreground-muted">{tenure(p.member.memberYears) || "—"}</span>}
              </div>
            ))}
          </div>
        </div>

        {/* The empty state belongs to NEITHER layout, so it is stated once. */}
        {rows.length === 0 && !lookingUp && !filters.place && (
          <div className="px-4 py-12 text-center text-ui-sm text-foreground-subtle lg:px-7">No people match this view.</div>
        )}

        <ListPager total={rows.length} page={safePage} pageSize={PAGE_SIZE} onPage={setPage} />
        </>
        )}
      {confirmDialog}
    </ListLayout>
  );
}

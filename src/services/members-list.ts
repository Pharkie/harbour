import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { firstJoinedByMember, memberYearsByMember } from "./membership-history.js";
import { db } from "../db/client.js";
import { londonDayKey } from "../lib/format.js";
import { freeYearStage } from "../lib/free-year.js";
import { derivePersonStatus } from "../lib/member-status.js";
import { effectiveCountry, isUnplaced } from "../lib/placed-country.js";
import { nameOf } from "../lib/member-name.js";
import { eventTickets, members, membershipTiers, memberships, memberWorkLocations } from "../db/schema/index.js";
import { peopleSearchText } from "../lib/people-filter.js";
import { outwardCode } from "../lib/work-locations.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { reaches } from "../lib/capabilities.js";
import { listsArchived, rowFor, type MemberRecord, type PeopleRow } from "../lib/people-list.js";
import { currentMembershipFirst, liveMembership } from "./membership-check.js";
import { donatedYearsByPerson, lastAttendedByPerson, newsletterSql, onCommitteeSql, spokeAtByPerson, ukcpRenewedIds } from "./people-facets.js";

// The People list, its search rows and map pins, and the Society's member
// count. Re-exported by services/members.ts.

// "06 May 2019": the London day, as every other screen reads one, in the
// "DD Mon YYYY" shape the People list sorts by (`parseDate`, admin/data.ts,
// which holds the same month names).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];
export const fmtDate = (d: Date | null): string => {
  if (!d) return "";
  const [y, m, day] = londonDayKey(d).split("-");
  return `${day} ${MONTHS[Number(m) - 1] ?? ""} ${y}`;
};

/**
 * The People list: every non-deleted person, each row carrying only the fields
 * the actor's role reads on the list (`rowFor`, lib/people-list.ts). A role
 * holding the list scoped to an audience's parts (the Emails admin) gets the
 * first row and tier, status and country; a role without it (the Events admin)
 * is refused, and finds a person through the search instead. Archived people
 * are left out for a role that cannot read the filing state (`listsArchived`).
 */
export async function listMembers(actor: Actor): Promise<PeopleRow[]> {
  if (!actor || !reaches(actor, "people.list")) throw new ServiceError("forbidden", "You don't have access to this area");
  const rows = await queryPeople();
  const archived = listsArchived(actor);
  return rows.filter((r) => archived || r.filingState !== "archived").map((r) => rowFor(actor, r));
}

/**
 * The People payload with NO authorisation check — the query listMembers wraps.
 * Exported for services that resolve a person-set on their own authority:
 * campaign audiences (services/campaigns.ts) evaluate saved-view filters over
 * exactly this payload so the audience matches the People list row-for-row, and
 * system sends (event reminders) have no actor at all. Never call from a route;
 * out-of-process consumers go through listMembers.
 */
export async function queryPeople(now: Date = new Date()): Promise<MemberRecord[]> {
  // 🛑 EVERY NON-DELETED PERSON APPEARS. What kind of person somebody is comes
  // from the facets, never from whether they are listed: a rule such as "a
  // membership, a booking or a tag" would decide who exists here, and so who
  // any campaign could reach.
  const hasTicket = sql<boolean>`exists (select 1 from ${eventTickets} where ${eventTickets.memberId} = ${members.id})`;

  // 🛑 ONE ROW PER PERSON, not per membership, and the row is their CURRENT
  // membership by the order every other screen uses (`currentMembershipFirst`),
  // so People, the record and the member's own account name the same one.
  //
  // The LEFT JOIN emits a row per membership, and a person can hold more than
  // one: a rejoin after a lapse inserts a NEW row and leaves the old lapsed one
  // in place. Without the DISTINCT ON they appear twice, once "Active" and once
  // "Former member", and match the "Former members" email audience while
  // holding a live membership.
  const rows = await db
    .selectDistinctOn([members.id], {
      id: members.id,
      first: members.firstName,
      last: members.lastName,
      fullName: members.fullName,
      email: members.email,
      accreditation: members.accreditation,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      directoryOptIn: members.directoryOptIn,
      ukcpRegistered: members.ukcpRegistered,
      avatarPath: members.avatarPath,
      country: members.country,
      placedCountry: members.placedCountry,
      placedNation: members.placedNation,
      // The three facts `unplaced` reads: an address that could place them,
      // and no coordinates. Selected for the flag, never returned as such.
      postcode: members.postcode,
      town: members.town,
      latitude: members.latitude,
      longitude: members.longitude,
      // With the postcode and town above and the practice locations below:
      // what the search box reads (`searchText`, contact details).
      phone: members.phone,
      // The FILING axis, carried so People can facet on it and hide archived
      // records by default (design Rev B §37-38). Distinct from membership
      // status: "former" is derived the moment a membership lapses, archived is
      // a filing decision taken much later.
      filingState: members.filingState,
      tierSlug: membershipTiers.slug,
      // The tier's own name and price, carried per row rather than mapped from
      // the slug in the browser. This is what makes a fifth tier arrive with a
      // real badge and a real rate instead of "—" and a literal £50.
      tierName: membershipTiers.name,
      tierPricePennies: membershipTiers.pricePennies,
      status: memberships.status,
      renewalType: memberships.renewalType,
      startedAt: memberships.startedAt,
      currentPeriodEnd: memberships.currentPeriodEnd,
      // The facts `freeYearStage` reads — `memberships.status` above is the
      // fifth. Selected here rather than asked per row: the secretary's queue is
      // a facet on this list, and a facet that needed a second query per person
      // would be a facet nobody could count.
      introductoryAppliedAt: memberships.introductoryAppliedAt,
      introductoryApprovedAt: memberships.introductoryApprovedAt,
      introductoryDeclinedAt: memberships.introductoryDeclinedAt,
      emailVerifiedAt: members.emailVerifiedAt,
      // Selected for `derivePersonStatus` below, not for display: a `cancelled`
      // membership paid through to a future date is a MEMBER, and the status
      // column cannot tell without the dates.
      cancelAt: memberships.cancelAt,
      hasTicket,
      onCommittee: onCommitteeSql(),
      newsletter: newsletterSql(),
    })
    .from(members)
    // LEFT JOIN — a person with no membership (an event attendee, a subscriber,
    // a speaker) is kept.
    .leftJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(isNull(members.deletedAt))
    .orderBy(members.id, currentMembershipFirst(now));

  // The per-person facets, grouped — one query each, no row multiplication.
  // Imported here: the reminders send mail, and a static import would close a
  // cycle from the system emails back to this list.
  const { welcomeFollowUps } = await import("./welcome-reminders.js");
  const [spokeAt, donatedYears, lastAttended, ukcpRenewed, practices, firstJoined, memberYears, welcomes] = await Promise.all([spokeAtByPerson(), donatedYearsByPerson(), lastAttendedByPerson(now), ukcpRenewedIds(now), practicesByPerson(), firstJoinedByMember(), memberYearsByMember(now), welcomeFollowUps()]);

  return rows.map((r) => {
    const status = derivePersonStatus({ membershipStatus: r.status, hasTicket: r.hasTicket, cancelAt: r.cancelAt, currentPeriodEnd: r.currentPeriodEnd }, now);
    return {
      id: r.id,
      name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
      first: r.first,
      last: r.last,
      email: r.email,
      // The slug as stored, and the tier's own name and price beside it, so
      // there is nothing to map and nothing to be unmapped.
      tier: r.tierSlug,
      tierName: r.tierName,
      tierPricePennies: r.tierPricePennies,
      status,
      spokeAt: spokeAt.get(r.id) ?? [],
      donatedYears: donatedYears.get(r.id) ?? [],
      onCommittee: r.onCommittee,
      welcome: welcomes.get(r.id) ?? null,
      newsletter: r.newsletter,
      lastAttended: lastAttended.get(r.id) ?? {},
      ukcpRegistered: r.ukcpRegistered,
      ukcpRenewalOutstanding: r.ukcpRegistered && !ukcpRenewed.has(r.id),
      renewal: r.renewalType === "manual" ? "Manual" : "Auto",
      renews: fmtDate(r.currentPeriodEnd),
      ends: r.cancelAt != null,
      // 🛑 THE FIRST JOIN, as the record, the account and the exports say it, and
      // the years actually held: not the current row's start.
      joined: fmtDate(firstJoined.get(r.id) ?? null),
      memberYears: memberYears.get(r.id) ?? null,
      accreditation: r.accreditation ?? "Other",
      settings: r.settings ?? [],
      clientTypes: r.clientTypes ?? [],
      workTypes: r.workTypes ?? [],
      directoryOptIn: r.directoryOptIn,
      hasPhoto: r.avatarPath != null,
      // Carried so the People list can facet on it, which is what makes the
      // Members-by-country report's rows clickable. The PLACED country where
      // there is one — the same answer the map gives — and the typed one only
      // when nothing placed.
      country: effectiveCountry(r),
      nation: r.placedNation?.trim() || null,
      unplaced: isUnplaced(r),
      filingState: r.filingState,
      freeYearStage: freeYearStage(r),
      searchText: peopleSearchText({ phone: r.phone, town: r.town, postcode: r.postcode, places: practices.get(r.id) }),
      point: r.latitude != null && r.longitude != null ? { lat: r.latitude, lng: r.longitude } : null,
      locality: r.town?.trim() || (r.postcode ? (outwardCode(r.postcode) ?? "") : ""),
    };
  });
}

/** Every practice location's name, town and postcode, by person, for the search. */
async function practicesByPerson(): Promise<Map<string, { label: string | null; town: string | null; postcode: string | null }[]>> {
  const rows = await db
    .select({ memberId: memberWorkLocations.memberId, label: memberWorkLocations.label, town: memberWorkLocations.town, postcode: memberWorkLocations.postcode })
    .from(memberWorkLocations);
  const out = new Map<string, { label: string | null; town: string | null; postcode: string | null }[]>();
  for (const r of rows) {
    const list = out.get(r.memberId) ?? [];
    list.push(r);
    out.set(r.memberId, list);
  }
  return out;
}

// The shape the admin People "Map" view plots — one geocoded pin per member.
// Mirrors the public directory's ExploreMember, but covers EVERY member (not
// just the directory opt-ins) and links to the admin record, not a public slug.
export type MemberMapPin = {
  id: string;
  slug: string;
  name: string;
  /** @deprecated The dying pair. */
  first: string;
  /** @deprecated The dying pair. */
  last: string;
  accreditation: string;
  town: string;
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  lat: number;
  lng: number;
  distanceMiles: number | null;
};

/**
 * Every geocoded member, for the admin People map. Unlike the public directory
 * (opt-in only), this is the whole register — the admin can see where all
 * members are. Members without coordinates are omitted (no pin to place); the
 * caller shows the mapped-vs-total count.
 *
 * The whole list AND Home address and phone (`seesMap`): a pin is where the
 * home address placed somebody, row 2 of the matrix ("their pin on the staff
 * map"), so a role that may browse the list but not read an address (the
 * Emails admin) gets no map.
 */
export async function listMembersForMap(actor: Actor): Promise<MemberMapPin[]> {
  assertCan(actor, "people.list", "read");
  assertCan(actor, "person.contact", "read");
  const rows = await db
    .select({
      id: members.id,
      slug: members.slug,
      first: members.firstName,
      last: members.lastName,
      fullName: members.fullName,
      accreditation: members.accreditation,
      town: members.town,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      lat: members.latitude,
      lng: members.longitude,
    })
    .from(members)
    .where(isNull(members.deletedAt));

  return rows
    .filter((r): r is typeof r & { lat: number; lng: number } => r.lat != null && r.lng != null)
    .map((r) => ({
      id: r.id,
      slug: r.slug ?? "",
      name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
      first: r.first,
      last: r.last,
      accreditation: r.accreditation ?? "",
      town: r.town ?? "",
      settings: r.settings ?? [],
      clientTypes: r.clientTypes ?? [],
      workTypes: r.workTypes ?? [],
      lat: r.lat,
      lng: r.lng,
      distanceMiles: null,
    }));
}

/**
 * How many members the Society has, right now.
 *
 * "Members" on the public About page means CURRENT members, not everyone who
 * has ever been one (§34).
 *
 * A count, not a constant: the number must be wired, not transcribed from an
 * artboard (§38).
 *
 * 🛑 `liveMembership(now)`, NOT `status = 'active'`, or every member who
 * switches auto-renewal off drops out of the Society's own headline figure on
 * the day they click, with up to a year still to run. Understating your
 * membership on your public About page is the kind of wrong nobody notices,
 * because the number still looks like a number.
 *
 * Memberships that are lapsed with no `current_period_end` are unaffected:
 * `lapsed` never consults the dates. (Those nulls are a migration artefact to
 * be backfilled at cut-over, see docs/cut-over.md, and they matter only to
 * the auto-archive job's eligibility rule.)
 *
 * 🛑 DISTINCT PEOPLE. `memberships_one_active_per_member` enforces at most
 * one ACTIVE row per member; it says nothing about a `cancelled` row, so
 * somebody who let a membership run down and rejoined can satisfy this twice.
 *
 * Archived is excluded here as `services/membership-check.ts` excludes it, so
 * the public figure and every gate in the product answer "is this person a
 * member?" the same way.
 */
export async function activeMemberCount(now: Date = new Date()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${memberships.memberId})::int` })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt)));
  return Number(row?.n ?? 0);
}

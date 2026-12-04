import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { cleanMemberOf, cleanRegisteredWith } from "../lib/member-options.js";
import { db } from "../db/client.js";
import { freeYearStage } from "../lib/free-year.js";
import { derivePersonStatus, stripeCollects } from "../lib/member-status.js";
import { mayListInDirectory } from "./directory-eligibility.js";
import { isUnplaced, unplacedReason } from "../lib/placed-country.js";
import { nameOf } from "../lib/member-name.js";
import { UUID_RE } from "../lib/ids.js";
import { auditLog, eventTickets, members, membershipTiers, memberships, memberTwoFactor } from "../db/schema/index.js";
import { ServiceError, type Actor } from "./authz.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import { getMemberAffiliations } from "./affiliations.js";
import { committeePositionsFor } from "./committee.js";
import { can, opensRecord } from "../lib/capabilities.js";
import { currentMemberIds, currentMembershipId } from "./membership-check.js";
import { websiteChecksFor } from "./website-check.js";
import { hasAiAccess } from "./api-keys.js";
import { memberFieldVisible, recordFor, renewalDayKey, type AdminMemberFull, type AdminMemberRecord } from "../lib/member-admin.js";
import { fmtDate } from "./members-list.js";
import { firstJoinedByMember, memberYearsByMember } from "./membership-history.js";
import { fullDayKey, londonDayKey } from "../lib/format.js";

// A person's record for the admin, cut to what the actor's role may read.
// Re-exported by services/members.ts.

/**
 * A person's record opens for this actor, or it is a 403: the record and its
 * History. The Journal admin and the Conference organiser pick a person and
 * have no record (`opensRecord`, lib/capabilities.ts).
 */
export function assertOpensRecord(actor: Actor): void {
  if (!actor || !opensRecord(actor)) throw new ServiceError("forbidden", "You don't have access to this area");
}

/**
 * A person's record for the admin: every field the actor's role may read, and
 * no other.
 *
 * 🛑 BUILT BY CAPABILITY, NOT BY SECTION. Each field belongs to one row of the
 * agreed matrix (`MEMBER_FIELD_ACCESS`, lib/member-admin.ts), and a field the
 * role may not read is ABSENT from the JSON, not blanked: an Events admin gets
 * the name, email, photo, committee posts and member-or-not, and nothing about
 * the address, the membership, the listing or the UKCP work. The queries only
 * a hidden group needs are not run. The cut itself is `recordFor`, which is
 * also what tests/integration/person-record-access.integration.test.ts checks
 * every role's payload against.
 */
export async function getMemberForAdmin(actor: Actor, id: string): Promise<AdminMemberRecord | null> {
  assertOpensRecord(actor);
  if (!UUID_RE.test(id)) return null;
  const sees = (field: keyof AdminMemberFull) => memberFieldVisible(actor, field);
  // Legal name and access needs are `person.private`; see the note on
  // `legalName` below.
  const readsPrivate = can(actor, "person.private", "read");
  // WHICH membership row this record speaks for. Resolved first, or the join
  // below takes whichever row comes back and the answer moves between page
  // loads for anyone holding two; see currentMembershipId.
  const membershipId = await currentMembershipId(id);
  const [r] = await db
    .select({
      id: members.id,
      held: heldRoles,
      slug: members.slug,
      first: members.firstName,
      last: members.lastName,
      fullName: members.fullName,
      legalName: members.legalName,
      pronouns: members.pronouns,
      pronounsPublic: members.pronounsPublic,
      accessNeeds: members.accessNeeds,
      email: members.email,
      accreditation: members.accreditation,
      registeredWith: members.registeredWith,
      memberOf: members.memberOf,
      ukcpNumber: members.ukcpNumber,
      town: members.town,
      bio: members.bio,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      phone: members.phone,
      address: members.address,
      addressLine2: members.addressLine2,
      postcode: members.postcode,
      country: members.country,
      placedCountry: members.placedCountry,
      placedNation: members.placedNation,
      latitude: members.latitude,
      longitude: members.longitude,
      placedAttemptedAt: members.placedAttemptedAt,
      placedFailure: members.placedFailure,
      workEmail: members.workEmail,
      directoryOptIn: members.directoryOptIn,
      ukcpRegistered: members.ukcpRegistered,
      ukcpFirstRegistered: members.ukcpFirstRegistered,
      ukcpRound: members.ukcpRound,
      avatarPath: members.avatarPath,
      filingState: members.filingState,
      tierSlug: membershipTiers.slug,
      pendingTierName: sql<string | null>`(select t.name from membership_tiers t where t.id = ${memberships.pendingTierId})`,
      pendingTierAfter: memberships.pendingTierAfter,
      storedStatus: memberships.status,
      currentPeriodEnd: memberships.currentPeriodEnd,
      cancelAt: memberships.cancelAt,
      renewalType: memberships.renewalType,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      paymentActionRequiredAt: memberships.paymentActionRequiredAt,
      startedAt: memberships.startedAt,
      // The facts `freeYearStage` reads, resolved below rather than in the
      // island — see AdminMemberFull.freeYearStage. `storedStatus` above is the
      // fifth, and is mapped at the call.
      introductoryAppliedAt: memberships.introductoryAppliedAt,
      introductoryApprovedAt: memberships.introductoryApprovedAt,
      introductoryDeclinedAt: memberships.introductoryDeclinedAt,
      introductoryCourse: memberships.introductoryCourse,
      introductoryInstitution: memberships.introductoryInstitution,
      introductoryRegistryEmail: memberships.introductoryRegistryEmail,
      introductoryDeclinedReason: memberships.introductoryDeclinedReason,
      emailVerifiedAt: members.emailVerifiedAt,
      // The People list's own test for "Event attendee" (queryPeople), so a
      // record with no membership says what its list row says.
      hasTicket: sql<boolean>`exists (select 1 from ${eventTickets} where ${eventTickets.memberId} = ${members.id})`,
    })
    .from(members)
    // Pinned to the one row, not "any row for this member". A null id means
    // there are no membership rows at all, so the unpinned condition matches
    // nothing either and the left join still yields the member with empty
    // membership columns.
    .leftJoin(memberships, and(eq(memberships.memberId, members.id), membershipId ? eq(memberships.id, membershipId) : undefined))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(members.id, id), isNull(members.deletedAt)))
    .limit(1);
  if (!r) return null;
  // Only the groups the actor reads are looked up.
  const aff = sees("trainedInstitutionIds") ? await getMemberAffiliations(id) : { trained: [], current: [] };
  const committee = await committeePositionsFor(id);
  const member = (await currentMemberIds([id])).has(id);

  /* ── The two SIGN-IN facts the record states (§137, §142) ─────────────────
     Both are read-only and both need `person.signin` (MEMBER_FIELD_ACCESS):
     the payload NARROWS for a role without it rather than the component
     hiding what is still in the JSON. A role scoped to another section has
     no business knowing when somebody's password last moved. */
  let passwordChangedAt = "";
  let twoFactorSince = "";
  let aiAccess = false;
  if (sees("passwordChangedAt")) {
    // The audit log is the honest source — see the field's doc-comment in
    // lib/member-admin.ts for why `auth_credentials.createdAt` is not.
    const [lastSet] = await db
      .select({ at: auditLog.createdAt })
      .from(auditLog)
      .where(and(eq(auditLog.subjectId, id), eq(auditLog.action, "auth.password_set")))
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    passwordChangedAt = fmtDate(lastSet?.at ?? null);
    const [tfa] = await db
      .select({ confirmedAt: memberTwoFactor.confirmedAt })
      .from(memberTwoFactor)
      .where(eq(memberTwoFactor.memberId, id))
      .limit(1);
    twoFactorSince = fmtDate(tfa?.confirmedAt ?? null);
    aiAccess = await hasAiAccess(id);
  }

  // What the monthly link-check found on each address, so the website field can
  // say when it was last looked at. Read here rather than in the island because
  // the island only ever gets JSON.
  const websiteChecks = sees("websiteChecks") ? await websiteChecksFor(id) : [];

  const full: AdminMemberFull = {
    id: r.id,
    ...rolesFrom(r.held),
    committee,
    slug: r.slug ?? "",
    name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
    /** 🛑 LEGAL NAME AND ACCESS NEEDS NEED `person.private`, and they are folded
     *  out of the payload rather than hidden in the component.
     *
     *  They are the least basic things on the record: a legal name is what a
     *  member may have changed precisely so it is not on show (§75), and access
     *  needs are what somebody disclosed about themselves in order to take part
     *  (§82). A role scoped to another section — events_admin looking up an
     *  organiser — has no business with either.
     *
     *  Same shape as the history ledger's Record-changes rows: the payload
     *  NARROWS instead of the audience widening. Hiding them in the UI would
     *  leave them in the JSON, which is not the same thing.
     *
     *  events_admin still gets a member's access needs where it genuinely needs
     *  them — the attendee list, through its own events-gated service. */
    legalName: readsPrivate ? (r.legalName ?? "") : "",
    pronouns: r.pronouns ?? "",
    pronounsPublic: r.pronounsPublic,
    accessNeeds: readsPrivate ? (r.accessNeeds ?? "") : "",
    member,
    first: r.first,
    last: r.last,
    email: r.email,
    accreditation: r.accreditation ?? "",
    registeredWith: cleanRegisteredWith(r.registeredWith).map((x) => (x.body === "UKCP" && r.ukcpNumber ? { ...x, number: r.ukcpNumber } : x)),
    memberOf: cleanMemberOf(r.memberOf),
    town: r.town ?? "",
    bio: r.bio ?? "",
    settings: r.settings ?? [],
    clientTypes: r.clientTypes ?? [],
    workTypes: r.workTypes ?? [],
    tradingName: r.tradingName ?? "",
    website: r.website ?? "",
    websiteChecks,
    languages: r.languages ?? "",
    phone: r.phone ?? "",
    address: r.address ?? "",
    addressLine2: r.addressLine2 ?? "",
    postcode: r.postcode ?? "",
    country: r.country ?? "",
    placedCountry: r.placedCountry ?? null,
    placedNation: r.placedNation ?? null,
    // Why they are not on the map, in the report's words, so the record the
    // report sends the office to says the same thing. Null when placed or when
    // there is nothing to place by.
    unplacedReason: isUnplaced(r) ? unplacedReason(r) : null,
    placedAt: r.latitude != null && r.longitude != null ? { lat: r.latitude, lon: r.longitude } : null,
    workEmail: r.workEmail ?? "",
    trainedInstitutionIds: aff.trained.map((i) => i.id),
    currentInstitutionIds: aff.current.map((i) => i.id),
    directoryOptIn: r.directoryOptIn,
    // The shared rule rather than this query's tier row: "which tier are they
    // on now" has one answer, in one file.
    directoryListingAllowed: sees("directoryListingAllowed") ? await mayListInDirectory(id) : false,
    ukcpRegistered: r.ukcpRegistered,
    ukcpFirstRegistered: r.ukcpFirstRegistered,
    ukcpRound: r.ukcpRound,
    tierSlug: r.tierSlug ?? null,
    pendingTier: r.pendingTierName && r.pendingTierAfter ? { name: r.pendingTierName, on: fullDayKey(londonDayKey(r.pendingTierAfter)) } : null,
    storedStatus: r.storedStatus,
    // Resolved HERE, with real Dates and a clock — see AdminMemberFull.displayStatus.
    // With no membership it is the list's "Event attendee" or "Non-member",
    // never null.
    displayStatus: derivePersonStatus({ membershipStatus: r.storedStatus, hasTicket: r.hasTicket, cancelAt: r.cancelAt, currentPeriodEnd: r.currentPeriodEnd }),
    ends: r.cancelAt != null,
    stripeCollects: stripeCollects({ status: r.storedStatus, renewalType: r.renewalType, stripeSubscriptionId: r.stripeSubscriptionId, cancelAt: r.cancelAt }),
    renewalNeedsConfirmation: r.paymentActionRequiredAt != null,
    // `storedStatus` is this query's name for `memberships.status`, which
    // `freeYearStage` reads to tell a queue from a paid row. Mapped rather than
    // renamed: `displayStatus` above derives from the same column and the two
    // names are what keep them apart.
    freeYearStage: freeYearStage({ ...r, status: r.storedStatus }),
    freeYearCourse: r.introductoryCourse,
    freeYearInstitution: r.introductoryInstitution,
    freeYearRegistryEmail: r.introductoryRegistryEmail,
    freeYearDeclinedReason: r.introductoryDeclinedReason,
    // The London day the renewal falls due (`renewalDayKey`), which reads an
    // office-typed day back as typed: see the `currentPeriodEnd` write in
    // `updateMember`.
    renewalDate: r.currentPeriodEnd ? renewalDayKey(r.currentPeriodEnd) : "",
    joined: fmtDate((await firstJoinedByMember([id])).get(id) ?? null),
    memberYears: (await memberYearsByMember(new Date(), [id])).get(id) ?? null,
    hasPhoto: r.avatarPath != null,
    filingState: r.filingState,
    erasureArchive: sees("erasureArchive") ? await (await import("./erasure-requests.js")).erasureArchiveOutlook(id) : null,
    passwordChangedAt,
    twoFactorSince,
    aiAccess,
  };
  return recordFor(actor, full);
}

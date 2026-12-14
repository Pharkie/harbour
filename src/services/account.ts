import { and, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import { liveUntil } from "./event-attendance-sql.js";
import { passwordProblem, type PasswordProblem } from "../lib/password-rules.js";
import { isBreachedPassword } from "./breached-passwords.js";
import { authCredentials, contributions, eventTickets, events, memberAffiliations, members, membershipPeriods, membershipTiers, memberships } from "../db/schema/index.js";
import { formerTenureLine, membershipTenure } from "../lib/membership-history.js";
import { firstJoinedByMember } from "./membership-history.js";
import { awaitsCard, freeYearAwaitsCard, isOverdueRenewal } from "../lib/membership-renewal.js";
import { currentMembershipFirst, hasCurrentMembership, isAbandonedJoin } from "./membership-check.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import { requestEmailChange } from "./email-change.js";
import { hashPassword, verifyPassword } from "./auth.js";
import type { Actor } from "./authz.js";
import { normalizeLanguages } from "./directory.js";
import { mayListInDirectory } from "./directory-eligibility.js";
import { homeCoordinatePatch } from "./home-address.js";
import { findOrCreateMemberInstitution, getMemberAffiliations, replaceMemberAffiliations } from "./affiliations.js";
import { deriveStatus, type MemberStatus } from "./members.js";
import { directoryPlacement, reasonCannotListInDirectory } from "./work-locations.js";
import { isUnplaced, unplacedReason } from "../lib/placed-country.js";
import { isStorablePostcode, normalisePostcode } from "../lib/work-locations.js";
import { normaliseWebsites, tidyLocation, tidyName, websiteProblems } from "../lib/membertext.js";
import { nameOf, splitLegacyName } from "../lib/member-name.js";
import { fullDate, pounds, tierPrice } from "../lib/format.js";
import { refundOpen, seatShareOf } from "../lib/event-refund.js";
import { stripeCanRefund } from "./events-cancel.js";
import { introductoryOfferLine, tierIsBillable, tierNeverExpires } from "../lib/membership-tiers.js";
import { ACCREDITATIONS, cleanMemberOf, cleanRegisteredWith, registersColumns, throughSociety, type MembershipEntry, type RegisteredEntry, SETTING_OPTIONS, CLIENT_TYPE_OPTIONS, WORK_TYPE_OPTIONS } from "../lib/member-options.js";
import { storedCountry } from "../lib/countries.js";
import type { WebsiteCheckView } from "../lib/website-check.js";
import { websiteChecksFor } from "./website-check.js";
import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, CONCESSION_OPTIONS, SPECIALIST_TRAINING_OPTIONS, DIRECTORY_TIER_EXCLUDED_MEMBER, pickKnown } from "../lib/directory-fields.js";

// Member self-service. Distinct from the admin `members` service: here the actor
// operates on *their own* record, so authorization is "are you signed in as this
// member" (actor.id present), not the staff `assertAdmin` gate.

export type PasswordChangeResult = "ok" | "unauthenticated" | "weak" | "breached" | "no_credential" | "wrong_current";

// The rules themselves live in lib/password-rules.ts — client-safe, so the forms
// can state them before the server has to refuse anything. Re-exported here
// because this is where every caller already looks.
export { MIN_PASSWORD_LENGTH, passwordProblem, PASSWORD_LABEL_SUFFIX, PASSWORD_MESSAGES } from "../lib/password-rules.js";

/** Pure: is a proposed new password acceptable? Exported for unit tests. */
export function validateNewPassword(password: unknown): boolean {
  return passwordProblem(password) === null;
}

/** The first thing wrong with a proposed new password, the breach check
 *  included, or null. Every path that SETS a password asks this. */
export async function newPasswordProblem(password: unknown): Promise<PasswordProblem | null> {
  const problem = passwordProblem(password);
  if (problem) return problem;
  return (await isBreachedPassword(password as string)) ? "breached" : null;
}

/**
 * A signed-in member changes their own password: verify the current one, then
 * replace the hash. It touches no session: the route then ends every other
 * session and keeps the caller's own. Returns a result code the route maps to
 * a message; never throws on a bad input.
 */
export async function changeOwnPassword(actor: Actor, currentPassword: string, newPassword: string): Promise<PasswordChangeResult> {
  if (!actor?.id) return "unauthenticated";
  if (!validateNewPassword(newPassword)) return "weak";
  if ((await newPasswordProblem(newPassword)) === "breached") return "breached";
  const [cred] = await db
    .select({ id: authCredentials.id, hashedPassword: authCredentials.hashedPassword })
    .from(authCredentials)
    .where(and(eq(authCredentials.memberId, actor.id), eq(authCredentials.type, "password")))
    .limit(1);
  if (!cred?.hashedPassword) return "no_credential";
  if (!verifyPassword(cred.hashedPassword, currentPassword)) return "wrong_current";
  await db.update(authCredentials).set({ hashedPassword: hashPassword(newPassword) }).where(eq(authCredentials.id, cred.id));
  // Who changed the credential that signs in as this person, and when. Not the
  // password, not a hash — the fact of the change and the route it came by.
  await recordAudit({ actor, action: "auth.password_set", subjectId: actor.id, subjectLabel: "their own password", detail: { via: "account" } });
  return "ok";
}

// ── Own directory profile (self-service) ─────────────────────────────────────

/** Client-type / offering options shown as toggles on the profile editor — the
 *  canonical list (shared with the directory facets + the admin) lives in
 *  lib/member-options; re-exported here for this module's importers. */
export { SETTING_OPTIONS, CLIENT_TYPE_OPTIONS, WORK_TYPE_OPTIONS };

export type OwnProfile = {
  /** What the Society calls them (§75). One field. */
  name: string;
  /** Only where a form requires it — Gift Aid, HMRC, UKCP. Empty is normal. */
  legalName: string;
  /** Free text, theirs. Empty is normal and is never rendered (§67). */
  pronouns: string;
  /** Their choice to show pronouns in the directory listing (§77). Default off. */
  pronounsPublic: boolean;
  /** Private free text the office acts on when writing or when they book (§82). */
  accessNeeds: string;
  /** @deprecated The dying pair — read `name`. */
  firstName: string;
  /** @deprecated The dying pair — read `name`. */
  lastName: string;
  email: string;
  bio: string;
  accreditation: string;
  town: string;
  /** Country of residence (canonical) — powers the public directory Country facet. */
  country: string;
  /** "You work with" — three axes. */
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  directoryOptIn: boolean;
  /** Whether their OWN address is one of the published locations. Both this and
   *  directoryOptIn must be true before any part of the postcode is public — which
   *  is what the district note on /account/details keys off. */
  directoryUseHomeAddress: boolean;
  slug: string | null;
  hasPhoto: boolean;
  /** Public directory extras (shown on the listing). */
  tradingName: string;
  website: string;
  /** What the monthly reachability check found on each listed address. Empty
   *  until the job has reached this member — see services/website-check.ts. */
  websiteChecks: WebsiteCheckView[];
  languages: string;
  /** Private contact details (not shown in the public directory). */
  phone: string;
  address: string;
  addressLine2: string;
  /** The member's OWN postcode — private, and the thing that places them on the
   *  directory map when they publish their own address. */
  postcode: string;
  workEmail: string;
  /** Institution affiliations (ids) — where they trained / are currently affiliated. */
  trainedInstitutionIds: string[];
  currentInstitutionIds: string[];
  /** Society-administered UKCP registration — read-only here (staff-managed). */
  ukcpRegistered: boolean;
  /** The member's UKCP registration number, as they give it. Display, not a filter. */
  ukcpNumber: string;
  /** Find a Therapist's two lists, as stored (lib/member-options.ts). UKCP's
   *  number is `ukcpNumber`; UKCP through the Society is `ukcpRegistered`. */
  registeredWith: RegisteredEntry[];
  memberOf: MembershipEntry[];
  // ── The three directory panels of design notice §78 ────────────────────────
  // Access is NOT here: it is asked per ADDRESS, so it travels with the
  // addresses (services/work-locations.ts) — each practice address carries its
  // own, and the member's own address carries `homeAccessFeatures`, which
  // `directoryPlacement` returns alongside the rest of that address's state.
  // Canonical option lists and the rules that go with them:
  // lib/directory-fields.ts.
  /** "£70", or a range — "£60–£90". */
  feePerSession: string;
  concessionaryRate: string;
  /** CONCESSION_OPTIONS. */
  concessions: string[];
  feesNote: string;
  /** AREAS_OF_EXPERIENCE_OPTIONS — their practice, not their identity. */
  areasOfExperience: string[];
  /** ALSO_TRAINED_IN_OPTIONS and SPECIALIST_TRAINING_OPTIONS: beside existential. */
  alsoTrainedIn: string[];
  specialistTrainings: string[];
  /**
   * Why the address they have given is not on the map, or null when it is (or
   * when there is nothing to place).
   *
   * 🛑 The member must be told, not only the office: otherwise they save an
   * address the geocoder cannot find, read "Your details have been saved.", and
   * opt into a listing that never appears on the map.
   *
   * Same two functions the record and the report use (`isUnplaced` /
   * `unplacedReason`, lib/placed-country.ts), so the member and the office
   * cannot be given different reasons for one address.
   */
  unplacedReason: string | null;
};

/** The signed-in member's own editable directory profile. Self-service: actor.id. */
export async function getOwnProfile(actor: Actor): Promise<OwnProfile | null> {
  if (!actor?.id) return null;
  const [m] = await db
    .select({
      fullName: members.fullName,
      legalName: members.legalName,
      pronouns: members.pronouns,
      pronounsPublic: members.pronounsPublic,
      accessNeeds: members.accessNeeds,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      bio: members.bio,
      accreditation: members.accreditation,
      town: members.town,
      country: members.country,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      directoryOptIn: members.directoryOptIn,
      directoryUseHomeAddress: members.directoryUseHomeAddress,
      slug: members.slug,
      avatarPath: members.avatarPath,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      phone: members.phone,
      address: members.address,
      addressLine2: members.addressLine2,
      postcode: members.postcode,
      workEmail: members.workEmail,
      ukcpRegistered: members.ukcpRegistered,
      ukcpNumber: members.ukcpNumber,
      registeredWith: members.registeredWith,
      memberOf: members.memberOf,
      feePerSession: members.feePerSession,
      concessionaryRate: members.concessionaryRate,
      concessions: members.concessions,
      feesNote: members.feesNote,
      areasOfExperience: members.areasOfExperience,
      alsoTrainedIn: members.alsoTrainedIn,
      specialistTrainings: members.specialistTrainings,
      // Placement — read for `unplacedReason` below, never rendered raw.
      latitude: members.latitude,
      placedAttemptedAt: members.placedAttemptedAt,
      placedFailure: members.placedFailure,
    })
    .from(members)
    .where(eq(members.id, actor.id))
    .limit(1);
  if (!m) return null;
  const aff = await getMemberAffiliations(actor.id);
  // The member sees the same link-check result the office does — one formatter,
  // one wording, so a support email never starts with two screens disagreeing.
  const websiteChecks = await websiteChecksFor(actor.id);
  return {
    name: nameOf(m),
    legalName: m.legalName ?? "",
    pronouns: m.pronouns ?? "",
    pronounsPublic: m.pronounsPublic,
    accessNeeds: m.accessNeeds ?? "",
    firstName: m.firstName,
    lastName: m.lastName,
    email: m.email,
    bio: m.bio ?? "",
    accreditation: m.accreditation ?? "",
    town: m.town ?? "",
    country: m.country ?? "",
    settings: Array.isArray(m.settings) ? m.settings : [],
    clientTypes: Array.isArray(m.clientTypes) ? m.clientTypes : [],
    workTypes: Array.isArray(m.workTypes) ? m.workTypes : [],
    directoryOptIn: m.directoryOptIn,
    directoryUseHomeAddress: m.directoryUseHomeAddress,
    slug: m.slug ?? null,
    hasPhoto: m.avatarPath != null,
    tradingName: m.tradingName ?? "",
    website: m.website ?? "",
    websiteChecks,
    languages: m.languages ?? "",
    phone: m.phone ?? "",
    address: m.address ?? "",
    addressLine2: m.addressLine2 ?? "",
    postcode: m.postcode ?? "",
    workEmail: m.workEmail ?? "",
    trainedInstitutionIds: aff.trained.map((i) => i.id),
    currentInstitutionIds: aff.current.map((i) => i.id),
    ukcpRegistered: throughSociety(m.ukcpRegistered),
    ukcpNumber: m.ukcpNumber ?? "",
    registeredWith: cleanRegisteredWith(m.registeredWith),
    memberOf: cleanMemberOf(m.memberOf),
    feePerSession: m.feePerSession ?? "",
    concessionaryRate: m.concessionaryRate ?? "",
    concessions: Array.isArray(m.concessions) ? m.concessions : [],
    feesNote: m.feesNote ?? "",
    areasOfExperience: Array.isArray(m.areasOfExperience) ? m.areasOfExperience : [],
    alsoTrainedIn: Array.isArray(m.alsoTrainedIn) ? m.alsoTrainedIn : [],
    specialistTrainings: Array.isArray(m.specialistTrainings) ? m.specialistTrainings : [],
    // Mirrors `getMemberForAdmin` exactly (services/members-record.ts): the reason only
    // when there is an address to place and it has not been placed.
    unplacedReason: isUnplaced(m) ? unplacedReason(m) : null,
  };
}

/**
 * A member's own access and communication needs, and nothing else.
 *
 * Deliberately NOT on `SessionMember`. Putting it there would read it on every
 * request for every page, when one screen needs it — and it is the most personal
 * thing on the record, so the fewer places it travels the better. The public
 * event page calls this only when there is a booking panel to prefill (§85).
 *
 * Self-service: their own row, by actor id, or null.
 */
export async function getOwnAccessNeeds(actor: Actor): Promise<string | null> {
  if (!actor?.id) return null;
  const [row] = await db.select({ accessNeeds: members.accessNeeds }).from(members).where(eq(members.id, actor.id)).limit(1);
  return row?.accessNeeds?.trim() || null;
}

/**
 * The dietary notes this member gave at their latest earlier booking,
 * so a catered event's booking box starts with them (lib/dietary.ts). Their
 * own places only; a cancelled place counts, since the answer was still theirs.
 */
export async function getOwnLastDietary(actor: Actor): Promise<string | null> {
  if (!actor?.id) return null;
  const [row] = await db
    .select({ dietary: eventTickets.dietaryRequirements })
    .from(eventTickets)
    .where(and(eq(eventTickets.memberId, actor.id), isNotNull(eventTickets.dietaryRequirements)))
    .orderBy(desc(eventTickets.createdAt))
    .limit(1);
  return row?.dietary?.trim() || null;
}

export type OwnProfilePatch = {
  name?: string;
  legalName?: string;
  pronouns?: string;
  pronounsPublic?: boolean;
  accessNeeds?: string;
  email?: string;
  bio?: string;
  accreditation?: string;
  /** 🛑 The NUMBER, which the member owns. Not `ukcpRegistered`, which is the
   *  staff-managed gate for registering through the Society and must stay staff-only. */
  ukcpNumber?: string;
  /** Both of Find a Therapist's lists, from `registersFromForm`. Writes
   *  `registered_with`, `member_of`, UKCP's number and the legacy
   *  `accreditation` together (`registersColumns`). */
  registers?: { registeredWith: RegisteredEntry[]; memberOf: MembershipEntry[] };
  town?: string;
  country?: string;
  settings?: string[];
  clientTypes?: string[];
  workTypes?: string[];
  directoryOptIn?: boolean;
  tradingName?: string;
  website?: string;
  languages?: string;
  phone?: string;
  address?: string;
  addressLine2?: string;
  postcode?: string;
  workEmail?: string;
  trainedInstitutionIds?: string[];
  currentInstitutionIds?: string[];
  /** Free-text "Other" institution the member typed — created (unapproved) + linked. */
  otherTrainedName?: string;
  otherCurrentName?: string;
  /** §78's fees and areas of experience. Access is per location, so it is not here. */
  feePerSession?: string;
  concessionaryRate?: string;
  concessions?: string[];
  feesNote?: string;
  areasOfExperience?: string[];
  alsoTrainedIn?: string[];
  specialistTrainings?: string[];
};

export type UpdateOwnProfileResult =
  /** Saved. `optInBlockedReason` is set when the save went through but the
   *  Find-a-therapist toggle could NOT be turned on for want of an address. */
  | { ok: true; optInBlockedReason?: string }
  | { ok: false; reason: "email_taken" | "email_invalid" | "email_too_many" | "email_unproven" | "invalid_postcode" | "name_required" | "website_invalid" | "website_not_public" };

const PROFILE_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Hard length cap for free-text profile fields — defence-in-depth against an
 *  oversized POST bloating a row or a faceted field (the form has no length
 *  limit of its own). Trims to `n` characters; empty stays empty. */
const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

/** A stored value and a new one, compared as the database would hold them. */
const comparable = (v: unknown): string => JSON.stringify(v instanceof Date ? v.toISOString() : typeof v === "number" ? String(v) : (v ?? null));

/** The keys of `set` whose value differs from the member's stored one. */
async function changedMemberFields(memberId: string, set: Record<string, unknown>): Promise<string[]> {
  const keys = Object.keys(set).filter((k) => k !== "updatedAt");
  if (keys.length === 0) return [];
  const [row] = await db.select().from(members).where(eq(members.id, memberId)).limit(1);
  if (!row) return [];
  const stored = row as Record<string, unknown>;
  return keys.filter((k) => comparable(stored[k]) !== comparable(set[k]));
}

/** A member's institutions as two sorted lists, to tell whether a save moved them. */
async function affiliationKeys(memberId: string): Promise<{ trained: string; current: string }> {
  const rows = await db.select({ institutionId: memberAffiliations.institutionId, kind: memberAffiliations.kind }).from(memberAffiliations).where(eq(memberAffiliations.memberId, memberId));
  const of = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => r.institutionId).sort().join(",");
  return { trained: of("trained"), current: of("current") };
}

/**
 * A signed-in member edits their OWN profile. Self-service (actor.id), so it
 * cannot touch staff-managed fields (tier, status, role, ukcpRegistered). It
 * includes name + email (their own identity): email is normalised, format- and
 * uniqueness-checked, because it is the sign-in identity. The "you work with"
 * axes are constrained to known options.
 *
 * 🛑 A NEW EMAIL IS NOT WRITTEN HERE. It is a request: a link goes to the new
 * address and the change happens when the member opens it, signed in
 * (services/email-change.ts). The old address keeps working until then.
 *
 * 🛑 A refused field is skipped; every other field on the post is still written.
 * The welcome wizard's details step posts twelve fields at once, and one
 * mistyped email must not throw the rest away, invisibly, behind a message
 * about the email alone.
 *
 * Same doctrine as `services/work-location-save.ts` and
 * `api/welcome/listing-where.ts`: attempt every write, remember the FIRST
 * refusal, and let the caller report it. That is what makes "Everything else
 * on this page has been saved" a fact. `{ ok: false }` therefore means "one
 * field was refused", never "nothing happened": the refused field is the only
 * one left untouched.
 */
export async function updateOwnProfile(actor: Actor, patch: OwnProfilePatch): Promise<UpdateOwnProfileResult> {
  if (!actor?.id) return { ok: false, reason: "email_invalid" };
  const set: Record<string, unknown> = {};
  /** The first field refused. Everything after it is still attempted. */
  let refusal: Exclude<UpdateOwnProfileResult, { ok: true }>["reason"] | null = null;
  const refuse = (reason: Exclude<UpdateOwnProfileResult, { ok: true }>["reason"]): void => {
    refusal ??= reason;
  };
  // 🛑 Name is one field, and writing it maintains the dying pair as a mirror.
  // The split is wrong for mononyms and family-name-first orders, so the pair is
  // a write-only concession to code that still reads it, never a way to display
  // a name (§75, and the warning on splitLegacyName).
  // 🛑 An EMPTY name is a refusal, not a no-op: ignoring it would flash "Your
  // details have been saved" over a name left unchanged. A name is the one field
  // on this form that cannot be blank: it is what every letter is addressed to.
  if (patch.name != null && !patch.name.trim()) refuse("name_required");
  if (patch.name != null && patch.name.trim()) {
    const name = tidyName(patch.name.trim());
    set.fullName = name;
    const legacy = splitLegacyName(name);
    set.firstName = legacy.firstName;
    set.lastName = legacy.lastName;
  }
  // Empty means "my legal name is the same", which is the normal state and is
  // stored as NULL rather than as a duplicate string — the record and the
  // account form both key their disclosure off it being absent (§82).
  if (patch.legalName != null) set.legalName = cap(patch.legalName.trim(), 200) || null;
  if (patch.pronouns != null) set.pronouns = cap(patch.pronouns.trim(), 60) || null;
  if (patch.pronounsPublic != null) set.pronounsPublic = patch.pronounsPublic;
  if (patch.accessNeeds != null) set.accessNeeds = cap(patch.accessNeeds.trim(), 2000) || null;
  if (patch.email != null) {
    const email = patch.email.trim().toLowerCase();
    // The sign-in identity, so a bad one is never asked for, but it costs them
    // nothing else: see the note on this function.
    if (!PROFILE_EMAIL_RE.test(email)) refuse("email_invalid");
    else {
      const [own] = await db.select({ email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
      // Unchanged is not a request: every save of the form posts the address
      // back, and a pending change must survive a save of the phone number.
      if (own && own.email.trim().toLowerCase() !== email) {
        const [clash] = await db.select({ id: members.id }).from(members).where(and(eq(members.email, email), ne(members.id, actor.id), isNull(members.deletedAt))).limit(1);
        if (clash) refuse("email_taken");
        else {
          const asked = await requestEmailChange(actor.id, email);
          if (!asked.ok) refuse(asked.reason === "unproven" ? "email_unproven" : "email_too_many");
        }
      }
    }
  }
  if (patch.bio != null) set.bio = cap(patch.bio.trim(), 4000) || null;
  if (patch.ukcpNumber != null) {
    // Trimmed and capped, otherwise stored as typed. There is no canonical
    // format to normalise to: the numbers members already carry in their
    // free-text accreditation are written every possible way ("UKCP 2011166432",
    // "UKCP no 09160668", "n. 2022288103"), and inventing a shape here would
    // mean rejecting somebody's real number because of a space.
    const n = patch.ukcpNumber.trim().slice(0, 40);
    set.ukcpNumber = n || null;
  }
  // Accreditation is a fixed picker (UKCP/BACP/Other); store only a known value so
  // a hand-crafted POST can't inject free text into a faceted field.
  if (patch.accreditation != null) {
    const a = patch.accreditation.trim();
    set.accreditation = (ACCREDITATIONS as readonly string[]).includes(a) ? a : null;
  }
  if (patch.registers != null) {
    // 🛑 UKCP THROUGH THE SOCIETY IS THE SOCIETY'S CALL, NOT THE MEMBER'S: kept ticked
    // whatever was posted (`registersColumns`).
    const [held] = await db.select({ ukcpRegistered: members.ukcpRegistered }).from(members).where(eq(members.id, actor.id)).limit(1);
    const cols = registersColumns(patch.registers.registeredWith, held?.ukcpRegistered ?? false);
    set.registeredWith = cols.registeredWith;
    set.ukcpNumber = cols.ukcpNumber;
    set.accreditation = cols.accreditation;
    set.memberOf = cleanMemberOf(patch.registers.memberOf);
  }
  if (patch.town != null) set.town = cap(tidyLocation(patch.town), 200) || null;
  // Country of residence → canonical (UK aliases collapse to "United Kingdom").
  // `storedCountry`, which services/members.ts also writes through, so one member
  // is never filed under both "UK" and "United Kingdom" by who edited them.
  if (patch.country != null) set.country = storedCountry(patch.country);
  // Each "you work with" axis is constrained to its own known options.
  if (patch.settings != null) set.settings = patch.settings.filter((s) => (SETTING_OPTIONS as readonly string[]).includes(s));
  if (patch.clientTypes != null) set.clientTypes = patch.clientTypes.filter((s) => (CLIENT_TYPE_OPTIONS as readonly string[]).includes(s));
  if (patch.workTypes != null) set.workTypes = patch.workTypes.filter((s) => (WORK_TYPE_OPTIONS as readonly string[]).includes(s));
  // THE DIRECTORY INVARIANT (see services/work-locations.ts): nobody is listed
  // with nowhere to be. This is the one route that could otherwise create that
  // state — a tick in the box with no address on file — so the toggle is refused
  // here rather than accepted and quietly broken.
  //
  // The rest of the save still applies. Discarding a page of profile edits because
  // of one checkbox would be a worse trade than leaving the listing off and saying
  // so: they keep their work, and the notice names the fix.
  //
  // AND IT PUBLISHES THE HOME ADDRESS RATHER THAN REFUSING, when that is the
  // only thing missing. Telling them to publish it or add a practice location
  // would be a dead end: both live on the public profile, which renders nothing
  // until the listing is on. Publishing it is what they asked for by flicking
  // the switch, and the directory shows the district, never the full postcode.
  let optInBlockedReason: string | null = null;
  if (patch.directoryOptIn != null) {
    if (patch.directoryOptIn && !(await mayListInDirectory(actor.id))) {
      // 🛑 The tier, asked first and answered on the server: a student may not
      // list themselves until qualified. Every writer that can switch a listing
      // on (/api/account/listing, /api/welcome/listing and
      // applyPendingListingOptIn) arrives here, so this one check is the whole
      // enforcement. The screens hide the control as well, and hiding a control
      // is not a gate.
      optInBlockedReason = DIRECTORY_TIER_EXCLUDED_MEMBER;
    } else if (patch.directoryOptIn) {
      const placement = await directoryPlacement(actor.id);
      if (!placement.useHome && placement.hasHomeLocation && placement.workLocationCount === 0) {
        set.directoryUseHomeAddress = true;
        // Re-ask with the change we are about to make, so the answer matches
        // what the member will actually have after this save.
        optInBlockedReason = await reasonCannotListInDirectory(actor.id, { useHome: true });
      } else {
        optInBlockedReason = await reasonCannotListInDirectory(actor.id);
      }
      if (!optInBlockedReason) set.directoryOptIn = true;
      else delete set.directoryUseHomeAddress;
    } else {
      set.directoryOptIn = false;
    }
  }
  if (patch.tradingName != null) set.tradingName = cap(patch.tradingName.trim(), 200) || null;
  if (patch.website != null) {
    // Refuse an address that cannot be one, at the moment it is typed: a typo
    // stored now is a broken link on the public listing for months. Reachability
    // is a separate monthly job, not a save gate.
    //
    // 🛑 And refuse one nobody outside this machine could reach: the monthly
    // checker fetches it from inside the box and shows the answer on the member's
    // own profile, so `http://169.254.169.254/…` or `http://harbour-db:5432/` must
    // never save. The two problems get two words, because "check it for typos" is
    // a lie about an address that has none.
    const problems = websiteProblems(patch.website);
    if (problems.some((p) => p.problem === "malformed")) refuse("website_invalid");
    else if (problems.length) refuse("website_not_public");
    else set.website = normaliseWebsites(patch.website);
  }
  if (patch.languages != null) set.languages = normalizeLanguages(patch.languages) || null;
  if (patch.phone != null) set.phone = cap(patch.phone.trim(), 60) || null;
  if (patch.address != null) set.address = cap(patch.address.trim(), 500) || null;
  if (patch.addressLine2 != null) set.addressLine2 = cap(patch.addressLine2.trim(), 500) || null;
  // The member's own postcode. Validated and geocoded on the way in, exactly as a
  // practice address is (services/work-locations.ts), because it feeds the same map
  // and the same "near me" search. Clearing it is allowed — but only while they are
  // not relying on it to be listed, which reasonCannotListInDirectory decides on the
  // next save of the directory toggle.
  /** The postcode was posted AND accepted — what decides whether the coordinate
   *  helper below is told about it. Refused, it must read the stored value
   *  rather than the `undefined` a skipped write leaves in `set`. */
  let postcodeWritten = false;
  if (patch.postcode != null) {
    const raw = patch.postcode.trim();
    if (raw === "") {
      set.postcode = null;
      postcodeWritten = true;
    } else {
      const postcode = normalisePostcode(raw);
      // Full postcode OR the bare district already in the column (see
      // isStorablePostcode): demanding a full one would refuse every member whose
      // record came from WordPress, on a field they had not touched.
      if (!isStorablePostcode(postcode)) refuse("invalid_postcode");
      else {
        set.postcode = postcode;
        postcodeWritten = true;
      }
    }
  }

  // What places them on the map, resolved in the SAME place the admin record uses
  // (services/home-address.ts): one implementation, so a member outside the UK is
  // placed from their town and country here as there.
  //
  // A patch may carry only part of the home address, or none of it, so it names
  // only the fields it has and the helper reads the rest from the record.
  Object.assign(
    set,
    await homeCoordinatePatch(actor.id, {
      // `postcodeWritten`, not `patch.postcode != null`: a REFUSED postcode is
      // absent from `set`, and reading it back as undefined would have told the
      // helper "no postcode" about a member whose stored one is perfectly good —
      // re-placing them from their town, or nowhere.
      postcode: postcodeWritten ? (set.postcode as string | null) : undefined,
      town: patch.town != null ? (set.town as string | null) : undefined,
      country: patch.country != null ? (set.country as string | null) : undefined,
    }),
  );
  if (patch.workEmail != null) set.workEmail = cap(patch.workEmail.trim(), 320) || null;
  // §78's fees and areas of experience. The two fee strings are free text on
  // purpose — a range is not a number, and not every member charges in sterling
  // — so they are capped and stored as written; the tick-boxes are constrained
  // to their canonical lists, like every other faceted field here, so a
  // hand-crafted POST cannot invent a facet option.
  if (patch.feePerSession != null) set.feePerSession = cap(patch.feePerSession.trim(), 60) || null;
  if (patch.concessionaryRate != null) set.concessionaryRate = cap(patch.concessionaryRate.trim(), 60) || null;
  if (patch.concessions != null) set.concessions = pickKnown(CONCESSION_OPTIONS, patch.concessions);
  if (patch.feesNote != null) set.feesNote = cap(patch.feesNote.trim(), 1000) || null;
  if (patch.areasOfExperience != null) set.areasOfExperience = pickKnown(AREAS_OF_EXPERIENCE_OPTIONS, patch.areasOfExperience);
  if (patch.alsoTrainedIn != null) set.alsoTrainedIn = pickKnown(ALSO_TRAINED_IN_OPTIONS, patch.alsoTrainedIn);
  if (patch.specialistTrainings != null) set.specialistTrainings = pickKnown(SPECIALIST_TRAINING_OPTIONS, patch.specialistTrainings);
  /** The training institutions live in their own table, so they are compared there. */
  const affiliationsChanged: string[] = [];
  if (patch.trainedInstitutionIds != null || patch.currentInstitutionIds != null || patch.otherTrainedName?.trim() || patch.otherCurrentName?.trim()) {
    const trained = [...(patch.trainedInstitutionIds ?? [])];
    const current = [...(patch.currentInstitutionIds ?? [])];
    // A typed "Other" institution: find-or-create (unapproved) and link it.
    if (patch.otherTrainedName?.trim()) {
      const id = await findOrCreateMemberInstitution(patch.otherTrainedName);
      if (id) trained.push(id);
    }
    if (patch.otherCurrentName?.trim()) {
      const id = await findOrCreateMemberInstitution(patch.otherCurrentName);
      if (id) current.push(id);
    }
    const before = await affiliationKeys(actor.id);
    await replaceMemberAffiliations(actor.id, trained, current);
    const after = await affiliationKeys(actor.id);
    if (before.trained !== after.trained) affiliationsChanged.push("trainedInstitutionIds");
    if (before.current !== after.current) affiliationsChanged.push("currentInstitutionIds");
  }
  // 🛑 THE AUDIT NAMES THE FIELDS THAT CHANGED, NEVER THEIR VALUES, as a staff
  // edit's does (`updateMember`, services/members-update.ts): the log answers "when did
  // this change, and who changed it", and must not become a second store of old
  // addresses for an erasure to reach. Every save of a form posts every field
  // back, so a field is named only when its stored value differs.
  const selfId = actor.id;
  const changed = [...(await changedMemberFields(selfId, set)), ...affiliationsChanged];
  if (Object.keys(set).length > 0 || changed.length > 0) {
    await db.transaction(async (tx) => {
      if (Object.keys(set).length > 0) await tx.update(members).set({ ...set, updatedAt: new Date() }).where(eq(members.id, selfId));
      if (changed.length > 0) await recordAuditIn(tx, { actor, action: "member.profile_updated", subjectId: selfId, detail: { fields: changed } });
    });
  }
  // The refusal is reported AFTER the write, which is the whole point: the
  // member gets the one message about the one field, and keeps the rest.
  if (refusal) return { ok: false, reason: refusal };
  return { ok: true, ...(optInBlockedReason ? { optInBlockedReason } : {}) };
}

// ── Account dashboard ────────────────────────────────────────────────────────

export type AccountSummary = {
  member: {
    firstName: string;
    lastName: string;
    email: string;
    /** 🛑 Membership, not account age: never `members.created_at`, the day a
     *  row was made (see `membershipTenure` below). All three are NULL for
     *  somebody who has never been a member. */
    memberSince: string | null;
    memberSinceYear: number | null;
    memberYears: number | null;
    /** 🛑 The past-tense fact, for a former member's kicker: "3 years a member,
     *  2019–2024". Built by `formerTenureLine` so the count and the range cannot
     *  drift apart, and NULL while any run is still open: a current member has no
     *  past tense to be written about. */
    formerTenureLine: string | null;
  };
  /** Their own choice: the Find a therapist switch on this page. NOT the same
   *  question as whether the public can see them — `listingSuspended` is. */
  directoryListed: boolean;
  /** Opted in, and NOT showing publicly, because Find a therapist lists current
   *  members only (services/directory.ts). The page must say so, or a former
   *  member reading the opt-in alone would think they were listed. */
  listingSuspended: boolean;
  /** Whether their TIER carries a Find a therapist listing at all
   *  (`mayListInDirectory`, services/directory-eligibility.ts). False for a
   *  student, and then this page offers no listing card: a switch that refuses
   *  every press is worse than none. /account/profile carries the one fact
   *  instead, as that is where a member looks for their listing. NOT the same
   *  question as `listingSuspended`, which is a lapse and comes back on its own. */
  listingAllowed: boolean;
  /** Public-directory URL slug (/find-a-therapist/<slug>), null when the member has none yet. */
  directorySlug: string | null;
  /** A headshot exists (manage via POST /api/members/<id>/photo). */
  hasPhoto: boolean;
  membership: {
    tierName: string;
    status: MemberStatus;
    /** Next renewal date, formatted ("Tue 1 Dec 2026"), + whole days until it. */
    renewsOn: string | null;
    renewsInDays: number | null;
    autoRenews: boolean;
    /** When auto-renewal is off: the date the membership ends ("Tue 1 Dec 2026"). */
    endsOn: string | null;
    /** That date has been and gone, so the label reads "Ended" rather than
     *  "Ends". The tense has to be decided HERE: `endsOn` is already formatted
     *  for reading, and a page cannot ask a string whether it is in the past. */
    ended: boolean;
    /** A live membership on a tier that never expires (Life): nothing renews,
     *  nothing ends and nothing is billed, so the card carries the rate alone
     *  and no renewal or payment controls. */
    neverEnds: boolean;
    price: string;
    /** What was offered — "Free for your first year, then £35 a year" — from
     *  `introductoryOfferLine`. 🛑 THE MONTHS ARE THE APPLICATION'S, falling
     *  back to the tier's: the office's tick-box moves and what somebody applied
     *  under does not. Null when nothing was offered. */
    introductoryOffer: string | null;
    /** This year is a granted free one, so the Rate row says "Free — first year"
     *  and not the tier's price. False the moment the free period is behind
     *  them, including for the same membership after they have paid. */
    inIntroductoryYear: boolean;
    /** Billing interval word ("year" / "month"), null for non-recurring. */
    interval: string | null;
    /** The card on file, once Stripe is live. */
    card: { brand: string; last4: string } | null;
    /**
     * A live membership that nothing can renew, because there is no card and no
     * Stripe subscription behind it.
     *
     * 🛑 Every migrated member arrives in this state. `autoRenews` cannot carry
     * it: false means BOTH "you switched it off" and "there was never anything to
     * switch", and the two need opposite words. A "Turn on auto-renewal" button
     * here would tell Stripe nothing and claim it had.
     *
     * The card says the membership renews by card once one is added, and offers
     * adding one. No invoice state: the Society renews none of them by invoice.
     */
    awaitingCard: boolean;
    /** ...and their year is already over, so the ask is a renewal — money today
     *  — rather than a card for a future date (`isOverdueRenewal`). Always false
     *  unless `awaitingCard` is true: it narrows that population, it does not
     *  replace it. */
    renewOverdue: boolean;
    /** A granted free year with nothing that will collect year two. Disjoint
     *  from `awaitingCard` — the free year is excluded there deliberately — and
     *  the account page draws the same button for both. */
    freeYearCard: boolean;
    /** A renewal payment is currently failing — show the "update your card" state. */
    paymentFailing: boolean;
    /**
     * The renewal is waiting for the member to authenticate it with their bank
     * (3D Secure, off-session — `invoice.payment_action_required`). Stripe's
     * hosted invoice page is where that happens, so the fact and the URL travel
     * together: without the second there is nothing to offer and the card says
     * nothing (see `confirmRenewalUrl`).
     *
     * 🛑 EXCLUSIVE WITH `paymentFailing` BY CONSTRUCTION, not by luck — each
     * settlement that sets one clears the other (services/stripe.ts). Two asks
     * about one payment is the state that rule exists to prevent, and the page
     * would have no honest way to choose between them.
     */
    confirmRenewalUrl: string | null;
    /** There's a live membership the member can manage (toggle renewal / update card).
     *  Never one that bills nothing (`neverEnds`). */
    manageable: boolean;
    /** This row is exactly what an unfinished join leaves behind: sole
     *  membership, `pending`/`auto`, never paid (`isAbandonedJoin`,
     *  membership-check.ts). The card offers the payment itself. */
    awaitingFirstPayment: boolean;
    /** The tier's join-form vocabulary — what a resumed payment POSTs as `tierSlug`. */
    tierSlug: string;
    /** A staff move off a student tier waiting for the renewal: the tier and
     *  rate that renewal is billed on (pending-tier-move.ts). */
    renewsAs: { tierName: string; price: string; interval: string | null } | null;
  } | null;
  activity: { kind: string; label: string; when: string }[];
  /** Every event they hold a live place on that has not started yet, soonest first. */
  upcoming: {
    title: string;
    startsAt: Date;
    endsAt: Date | null;
    location: string | null;
    slug: string;
    joinUrl: string | null;
    joinIsPersonal: boolean;
    /** The place, for the cancel button. */
    ticketId: string;
    /** What cancelling gives back: set only for a place they paid for, whose
     *  event's refund window is still open and whose payment Stripe can
     *  refund. Null means no cancel button (services/events-cancel.ts,
     *  `cancelOwnTicket`, asks the same). */
    cancel: { refundPennies: number } | null;
  }[];
};

const ACTIVITY_KIND: Record<string, string> = {
  subscription: "MEMBERSHIP",
  donation: "DONATION",
  event_ticket: "BOOKING",
  article_purchase: "PURCHASE",
  issue_purchase: "PURCHASE",
  registration_fee: "FEE",
};
const ACTIVITY_NOUN: Record<string, string> = {
  subscription: "Membership payment",
  donation: "Donation",
  event_ticket: "Event booking",
  article_purchase: "Journal article",
  issue_purchase: "Journal issue",
  registration_fee: "Registration fee",
};

/** The signed-in member's own account dashboard. Self-service: actor.id only. */
export async function getAccountSummary(actor: Actor, now: Date = new Date()): Promise<AccountSummary | null> {
  if (!actor?.id) return null;
  const [m] = await db
    .select({ firstName: members.firstName, lastName: members.lastName, email: members.email, createdAt: members.createdAt, directoryOptIn: members.directoryOptIn, slug: members.slug, avatarPath: members.avatarPath })
    .from(members)
    .where(eq(members.id, actor.id))
    .limit(1);
  if (!m) return null;

  // A staff move off a student tier, waiting for the renewal (pending-tier-move.ts).
  const pendingTier = alias(membershipTiers, "pending_tier");
  const [ms] = await db
    .select({
      status: memberships.status,
      currentPeriodEnd: memberships.currentPeriodEnd,
      renewalType: memberships.renewalType,
      cancelAt: memberships.cancelAt,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      cardBrand: memberships.cardBrand,
      cardLast4: memberships.cardLast4,
      paymentFailedAt: memberships.paymentFailedAt,
      paymentActionRequiredAt: memberships.paymentActionRequiredAt,
      paymentActionUrl: memberships.paymentActionUrl,
      introductoryUntil: memberships.introductoryUntil,
      /** What THIS application was made under — see `introductoryOffer` below. */
      appliedFreeMonths: memberships.introductoryFreeMonths,
      tierName: membershipTiers.name,
      tierSlug: membershipTiers.slug,
      pricePennies: membershipTiers.pricePennies,
      billingInterval: membershipTiers.billingInterval,
      introductoryFreeMonths: membershipTiers.introductoryFreeMonths,
      pendingTierName: pendingTier.name,
      pendingPricePennies: pendingTier.pricePennies,
      pendingBillingInterval: pendingTier.billingInterval,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .leftJoin(pendingTier, eq(pendingTier.id, memberships.pendingTierId))
    .where(eq(memberships.memberId, actor.id))
    .orderBy(currentMembershipFirst(now))
    .limit(1);

  const recent = await db
    .select({ type: contributions.type, amountPennies: contributions.amountPennies, status: contributions.status, createdAt: contributions.createdAt, recording: sql<boolean>`(${contributions.metadata}->>'recording') = 'true'` })
    .from(contributions)
    .where(eq(contributions.memberId, actor.id))
    .orderBy(desc(contributions.createdAt))
    .limit(5);

  const booked = await db
    .select({
      ticketId: eventTickets.id,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      slug: events.slug,
      location: events.location,
      format: events.format,
      refundPolicy: events.refundPolicy,
      contributionId: eventTickets.contributionId,
      amountPennies: contributions.amountPennies,
      refundedPennies: contributions.refundAmountPennies,
      compPlaces: sql<string | null>`${contributions.metadata}->>'compPlaces'`,
      paidStatus: contributions.status,
      payerId: contributions.memberId,
      source: contributions.source,
      paymentIntentId: contributions.stripePaymentIntentId,
      // Their OWN Zoom link if they have one, else the event's shared link.
      personalJoinUrl: eventTickets.zoomJoinUrl,
      sharedJoinUrl: events.joinUrl,
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(and(eq(eventTickets.memberId, actor.id), liveUntil(">", now), isNull(eventTickets.cancelledAt), isNull(events.cancelledAt)))
    .orderBy(events.startsAt);
  const cancels = await ownCancels(actor.id, booked, now);

  // The unfinished-join state, asked of the shared predicate rather than of the
  // one row above: it has to be their ONLY membership row, which a limit-1
  // select cannot know. Only worth asking when the row is pending at all.
  const awaitingFirstPayment = ms?.status === "pending" ? await isAbandonedJoin(actor.id) : false;

  // How long they have actually been a member — see `membershipTenure`.
  const periods = await db
    .select({ startedAt: membershipPeriods.startedAt, endedAt: membershipPeriods.endedAt })
    .from(membershipPeriods)
    .where(eq(membershipPeriods.memberId, actor.id));
  const ticked = membershipTenure(periods, now);
  // "Since" is the first join the whole product reads (`firstJoinedByMember`); the
  // years stay time actually held, gaps left out.
  const firstJoined = (await firstJoinedByMember([actor.id])).get(actor.id) ?? null;
  const tenure = { ...ticked, since: firstJoined ?? ticked.since };

  return {
    member: {
      firstName: m.firstName,
      lastName: m.lastName,
      email: m.email,
      memberSince: tenure.since ? fullDate(tenure.since) : null,
      memberSinceYear: tenure.since ? tenure.since.getFullYear() : null,
      memberYears: tenure.years,
      formerTenureLine: formerTenureLine(tenure),
    },
    directoryListed: m.directoryOptIn,
    // Opted in but not a current member: the switch is on and the public cannot
    // see them. Both facts are true and the page has to carry both.
    listingSuspended: m.directoryOptIn && !(await hasCurrentMembership(actor.id, now)),
    listingAllowed: await mayListInDirectory(actor.id),
    directorySlug: m.slug ?? null,
    hasPhoto: m.avatarPath != null,
    membership: ms
      ? (() => {
          const autoRenews = ms.renewalType === "auto" && !ms.cancelAt;
          const periodEnd = ms.currentPeriodEnd;
          const daysUntil = periodEnd ? Math.max(0, Math.ceil((periodEnd.getTime() - now.getTime()) / (24 * 3600 * 1000))) : null;
          // 🛑 The dates go in. Switching auto-renewal off writes `cancelled` on
          // the day of the click, so the bare status would call a member with
          // paid months left a "Former member", above "Ends 1 Dec 2027" on the
          // same card.
          const status = deriveStatus(ms.status, ms, now);
          // The one date behind both "Ends" and "Ended": what auto-renewal was
          // turned off in front of, or the period nothing renewed.
          //
          // 🛑 None for a live membership on a tier that never expires
          // (`tierNeverExpires`): a member moved onto Life keeps the period end
          // of the tier they left, and nothing ends on it.
          const neverEnds = ms.status === "active" && tierNeverExpires(ms.pricePennies);
          const endDate = autoRenews || neverEnds ? null : (ms.cancelAt ?? periodEnd ?? null);
          const card = ms.cardBrand && ms.cardLast4 ? { brand: ms.cardBrand, last4: ms.cardLast4 } : null;
          const inIntroductoryYear =
            ms.introductoryUntil != null && periodEnd != null && periodEnd.getTime() <= ms.introductoryUntil.getTime() && ms.introductoryUntil.getTime() > now.getTime();
          // Built once and asked twice: `awaitsCard` is who needs the ask, and
          // `isOverdueRenewal` is which ask it is. Two reads of one set of facts
          // cannot disagree; two copies of the facts could.
          const renewalFacts = {
            status,
            // 🛑 The tier, not `renewal_type`. `renewal_type = 'manual'` would
            // read every `auto` row the WordPress import creates (its
            // subscription stays in WordPress's Stripe) as needing nothing, and
            // would let a life membership through, which collects nothing and
            // never should.
            billable: tierIsBillable(ms),
            inIntroductoryYear,
            hasCard: card != null,
            hasSubscription: ms.stripeSubscriptionId != null,
            cancelAt: ms.cancelAt,
            currentPeriodEnd: ms.currentPeriodEnd,
          };
          return {
            tierName: ms.tierName,
            status,
            renewsOn: autoRenews && periodEnd ? fullDate(periodEnd) : null,
            renewsInDays: autoRenews ? daysUntil : null,
            autoRenews,
            endsOn: endDate ? fullDate(endDate) : null,
            ended: endDate != null && endDate.getTime() <= now.getTime(),
            neverEnds,
            // "Free", not "£0", for a granted tier (see `tierPrice`): on the
            // member's own "Rate" row, "£0" looks like an unset price rather
            // than the Society's word for what they hold.
            price: tierPrice(ms.pricePennies),
            // 🛑 The tier's own offer, not a sentence typed on a page. Built by
            // `introductoryOfferLine`, the same function /membership and /join
            // render, so the months and the price come from the tier row and
            // follow the office's changes (docs/membership-tiers.md). Null for a
            // tier that grants nothing, which is most of them.
            //
            // 🛑 The application's own months first, the tier's only as the
            // fallback. The stamp is the fact about her application; the tier is
            // what the office may since have changed, and read alone it would
            // quote a price to somebody who applied not to pay it. The fallback
            // covers a row written before the column existed.
            introductoryOffer: introductoryOfferLine({
              pricePennies: ms.pricePennies,
              billingInterval: ms.billingInterval,
              introductoryFreeMonths: ms.appliedFreeMonths ?? ms.introductoryFreeMonths,
            }),
            // 🛑 "Free — first year", not "£35/year": what you PAY THIS YEAR and
            // what the TIER COSTS are two numbers (docs/membership-tiers.md, "What
            // the member sees"), and the Rate row is about this year.
            // `introductoryUntil` is compared against the period end rather than
            // merely present, for the reason `isFirstYearEnding` gives: the stamp
            // is never cleared, so a member who paid at year one still carries it.
            inIntroductoryYear,
            interval: ms.billingInterval,
            card,
            // A granted free year is deliberately excluded: it has no card
            // BY DESIGN (docs/membership-tiers.md decision 4), its own three
            // rows already say so, and the entry point to paying for year two
            // is the year-one email 60 days out — not a button eleven months
            // early beside a membership the Society gave away.
            // The predicate lives in lib/membership-renewal.ts, so the
            // onboarding card step and this card cannot drift apart about who
            // is in this state.
            awaitingCard: awaitsCard(renewalFacts),
            // 🛑 The same population, past their end date: the ask is money today
            // rather than a card for later. Drawn from the shared predicate for
            // the same reason `awaitingCard` is: the account card and welcome
            // step 2b must offer one person one button.
            renewOverdue: isOverdueRenewal(renewalFacts, now),
            // 🛑 The free year gets the same ask, on this page only: the year-one
            // emails ask them to add a payment card, and this is the screen that
            // takes one.
            freeYearCard: freeYearAwaitsCard(renewalFacts),
            paymentFailing: ms.paymentFailedAt != null,
            // 🛑 BOTH HALVES OR NEITHER. The ask is "confirm your renewal", and
            // the only place a member can do that is Stripe's hosted invoice
            // page — so a flag with no URL would put a sentence on the card
            // demanding something the card cannot offer a route to. Collapsing
            // the pair into the URL itself is what stops that shape existing:
            // there is one field, and it is the button's href.
            confirmRenewalUrl: ms.paymentActionRequiredAt != null ? (ms.paymentActionUrl ?? null) : null,
            // The DISPLAYED status, deliberately: `setOwnAutoRenewal` accepts
            // exactly what displays as Active — `liveMembership`, so a
            // paid-through cancellation gets its "Turn on auto-renewal" button
            // and resuming reinstates the row (`active`, no end date). The
            // buttons and the API agree because both follow the same predicate;
            // tests/integration/account-summary.integration.test.ts holds the
            // two together.
            manageable: status === "Active" && !neverEnds,
            awaitingFirstPayment,
            tierSlug: ms.tierSlug,
            // The tier and rate the coming renewal is billed on, while a staff
            // move waits for it; null otherwise.
            renewsAs: ms.pendingTierName && ms.pendingPricePennies != null ? { tierName: ms.pendingTierName, price: tierPrice(ms.pendingPricePennies), interval: ms.pendingBillingInterval } : null,
          };
        })()
      : null,
    activity: recent.map((r) => ({
      kind: r.recording ? "RECORDING" : (ACTIVITY_KIND[r.type] ?? "ACTIVITY"),
      label: `${r.recording ? "Event recording" : (ACTIVITY_NOUN[r.type] ?? "Payment")} · ${pounds(r.amountPennies)}${r.status === "pending" ? " (pending)" : ""}`,
      when: fullDate(r.createdAt),
    })),
    upcoming: booked.map((b) => {
      const online = b.format === "online" || b.format === "hybrid";
      const join = online ? (b.personalJoinUrl ?? b.sharedJoinUrl) : null;
      return {
        title: b.title,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        location: b.location,
        slug: b.slug,
        joinUrl: join,
        // Only a per-registrant link carries the don't-share / one-device caveats;
        // the shared fallback has neither.
        joinIsPersonal: Boolean(b.personalJoinUrl),
        ticketId: b.ticketId,
        cancel: cancels.get(b.ticketId) ?? null,
      };
    }),
  };
}

/** What a member's own cancel would give back, or null where it is not theirs to
 *  cancel: a place somebody else paid for, a free one, one Stripe cannot refund,
 *  or past the event's refund window (`cancelOwnTicket` asks the same). One
 *  place of a booking for several gives back its share, by the rule the cancel
 *  itself refunds by (`seatShareOf`). */
async function ownCancels(
  actorId: string,
  booked: { ticketId: string; startsAt: Date; refundPolicy: string; contributionId: string | null; amountPennies: number | null; refundedPennies: number | null; compPlaces: string | null; paidStatus: string | null; payerId: string | null; source: string | null; paymentIntentId: string | null }[],
  now: Date,
): Promise<Map<string, { refundPennies: number }>> {
  const out = new Map<string, { refundPennies: number }>();
  for (const b of booked) {
    const left = (b.amountPennies ?? 0) - (b.refundedPennies ?? 0);
    if (!b.contributionId || b.paidStatus !== "succeeded" || left <= 0 || b.payerId !== actorId) continue;
    if (!refundOpen(b.startsAt, b.refundPolicy, now) || !(await stripeCanRefund(b))) continue;
    const seats = await db.select({ id: eventTickets.id, cancelledAt: eventTickets.cancelledAt, pricePennies: eventTickets.pricePennies }).from(eventTickets).where(eq(eventTickets.contributionId, b.contributionId));
    const share = seatShareOf(seats, b.ticketId, { amountPennies: b.amountPennies ?? 0, compPlaces: Number(b.compPlaces ?? 0) || 0 });
    const refundPennies = Math.min(share.refundPennies ?? left, left);
    if (refundPennies > 0) out.set(b.ticketId, { refundPennies });
  }
  return out;
}

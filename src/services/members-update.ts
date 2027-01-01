import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { londonDayKey } from "../lib/format.js";
import { STATUS_FOLLOWS_STRIPE, STRIPE_ENDS_STATUSES, stripeCollects } from "../lib/member-status.js";
import { normalizeLanguages } from "./directory.js";
import { mayListInDirectory } from "./directory-eligibility.js";
import { DIRECTORY_TIER_EXCLUDED_ADMIN } from "../lib/directory-fields.js";
import { homeCoordinatePatch } from "./home-address.js";
import { normaliseWebsites, tidyLocation, tidyName, websiteList, websiteProblems } from "../lib/membertext.js";
import { nameOf, splitLegacyName } from "../lib/member-name.js";
import { UUID_RE } from "../lib/ids.js";
import { isPlainEmail, keyEmailOf } from "../lib/plain-email.js";
import { storedCountry } from "../lib/countries.js";
import { cleanMemberOf, cleanRegisteredWith, registersColumns, type MembershipEntry, type RegisteredEntry } from "../lib/member-options.js";
import { isDayKey, isUkcpRound, type UkcpRound } from "../lib/registration-cycle.js";
import { members, memberships, passwordResetTokens } from "../db/schema/index.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { assertMayChangeStaffLogin } from "./staff-logins.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import { replaceMemberAffiliations } from "./affiliations.js";
import { reasonCannotListInDirectory } from "./work-locations.js";
import { isStorablePostcode, normalisePostcode } from "../lib/work-locations.js";
import { capabilityOn, opensRecord, roleCan, type Capability } from "../lib/capabilities.js";
import { currentMembershipFirst } from "./membership-check.js";
import { renewalDayKey, type AdminMemberRecord } from "../lib/member-admin.js";
import { getMemberForAdmin } from "./members-record.js";

// Saving a person's record: who may change which field, the API-key guard,
// and `updateMember`. Re-exported by services/members.ts.

export type MemberUpdate = {
  /** What the Society calls them — ONE field (§75). Writing it maintains the
   *  dying first/last pair as a mirror; see lib/member-name.ts. */
  name?: string;
  /** Only where a form requires it: Gift Aid, HMRC, UKCP. Empty stores NULL,
   *  which is the normal state and is what the record keys "show it only when it
   *  differs" off (§82). */
  legalName?: string;
  /** Staff can correct it like any contact field, but the ACCOUNT is where it is
   *  offered — the member is the source, and nothing in the interface ever
   *  guesses it (§67, §77). */
  pronouns?: string;
  pronounsPublic?: boolean;
  /** Private free text the office acts on (§82). */
  accessNeeds?: string;
  /** Their sign-in identity. Staff can change it (a typo'd address locks someone
   *  out of their own account and no one could fix it), but it is deliberately not
   *  part of the profile form — see the note in updateMember. */
  email?: string;
  /** Find a Therapist's "Registered with", UKCP's number on its UKCP row
   *  (lib/member-options.ts, `registersColumns`). */
  registeredWith?: RegisteredEntry[];
  memberOf?: MembershipEntry[];
  town?: string;
  bio?: string;
  settings?: string[];
  clientTypes?: string[];
  workTypes?: string[];
  tradingName?: string;
  website?: string;
  languages?: string;
  phone?: string;
  address?: string;
  addressLine2?: string;
  /** Their own postcode — what places them on the directory map when their own
   *  address is published. Validated + geocoded, as a practice address is.
   *  OPTIONAL in the real sense: an international member has none, and their town
   *  plus country does the placing instead (lib/work-locations.ts isPlaceable). */
  postcode?: string;
  /** Residence country. Part of the home address, and the disambiguator when a
   *  town has to be geocoded without a postcode. */
  country?: string;
  workEmail?: string;
  trainedInstitutionIds?: string[];
  currentInstitutionIds?: string[];
  directoryOptIn?: boolean;
  ukcpRegistered?: boolean;
  /** The UKCP register: "YYYY-MM-DD", or null to clear it. */
  ukcpFirstRegistered?: string | null;
  ukcpRound?: UkcpRound;
  // 🛑 NO TIER. A tier moves only through `changeMembershipTier`
  // (`POST /api/members/:id/tier`), which also moves the Stripe Price, records
  // the move, and turns auto-renewal off on a tier that bills nothing.
  // `updateMember` refuses a save that names one (`TIER_NOT_IN_SAVE`).
  storedStatus?: "pending" | "active" | "lapsed" | "cancelled";
  renewalDate?: string;
};

/**
 * THE FIELDS A ROLE WITHOUT PEOPLE-WRITE MAY SET, each under the capability
 * that lets it. People-write sets every field but those in `OWN_CAPABILITY`. A
 * save naming any other field is refused whole, so a field added to
 * `MemberUpdate` stays People-write's until it is classified here.
 *
 * The Registration officer sets "UKCP registered" (row 8 of the agreed matrix,
 * Edit), on a record it opens (#750), and the UKCP register.
 */
const NARROW_UPDATES: Partial<Record<keyof MemberUpdate, Capability>> = {
  ukcpRegistered: "person.ukcp-status",
  ukcpFirstRegistered: "person.ukcp-file",
  ukcpRound: "person.ukcp-file",
};

/**
 * THE FIELDS PEOPLE-WRITE DOES NOT REACH: each needs its own capability,
 * whoever saves. The UKCP register is part of the UKCP file, which the
 * Membership secretary does not hold although it writes the rest of a person.
 */
const OWN_CAPABILITY: Partial<Record<keyof MemberUpdate, Capability>> = {
  ukcpFirstRegistered: "person.ukcp-file",
  ukcpRound: "person.ukcp-file",
};

/** Throws unless the actor may make this save. Returns true when it is
 *  allowed only through `NARROW_UPDATES`, not People-write. */
function assertMayUpdate(actor: Actor, input: MemberUpdate): boolean {
  const keys = (Object.keys(input) as (keyof MemberUpdate)[]).filter((k) => input[k] !== undefined);
  // A field of a module that is off here (lib/modules.ts): nobody sets it.
  for (const k of keys) {
    const cap = (MEMBER_UPDATE_ACCESS as Partial<Record<keyof MemberUpdate, Capability>>)[k];
    if (cap && !capabilityOn(cap)) throw new ServiceError("forbidden", "You don't have access to this area");
  }
  if (actor?.viaKey) return assertKeyMayUpdate(actor, input);
  for (const k of keys) {
    const own = OWN_CAPABILITY[k];
    if (own) assertCan(actor, own, "edit");
  }
  if (roleCan(actor, "people", "write")) return false;
  const caps = keys.map((k) => NARROW_UPDATES[k]);
  if (keys.length === 0 || caps.some((c) => c === undefined)) {
    assertSection(actor, "people", "write");
    return false;
  }
  for (const cap of caps) assertCan(actor, cap!, "edit");
  return true;
}

/**
 * 🛑 THE FIELDS A KEY MAY CHANGE ON A PERSON, and the permission each needs at
 * Edit: `update_contact_details`'s (lib/mcp-tools.ts `CONTACT_ARGS`), by the
 * tool and by `PATCH /api/members/:id` alike (lib/api-key-routes.ts
 * `KEY_WRITES`), and whether they are listed on Find a therapist
 * (`set_directory_listing`), `update_person`'s name, legal name, pronouns
 * and access needs, `update_listing`'s listing fields and
 * `set_membership_dates`' status and renewal date and `set_ukcp_registration`'s
 * UKCP register, each under the permission that reads it (lib/member-admin.ts
 * `MEMBER_FIELD_ACCESS`). Any other field is refused to every key: institutions
 * and a tier are changed in Harbour, signed in. Country is written with the home address it places.
 * tests/unit/members.service.test.ts pins each.
 */
export const MEMBER_UPDATE_ACCESS = {
  name: "person.basic",
  legalName: "person.private",
  pronouns: "person.basic",
  accessNeeds: "person.private",
  email: "person.basic",
  phone: "person.contact",
  address: "person.contact",
  addressLine2: "person.contact",
  town: "person.contact",
  postcode: "person.contact",
  country: "person.contact",
  workEmail: "person.listing",
  // Pausing a Find a therapist listing (the set_directory_listing tool). A key
  // never puts one up: `assertKeyMayUpdate` refuses true.
  directoryOptIn: "person.listing",
  // The listing's own words and ticks (`update_listing`, held: they are public).
  registeredWith: "person.listing",
  memberOf: "person.listing",
  bio: "person.listing",
  settings: "person.listing",
  clientTypes: "person.listing",
  workTypes: "person.listing",
  tradingName: "person.listing",
  website: "person.listing",
  languages: "person.listing",
  // A membership's status and renewal date (`set_membership_dates`, held).
  storedStatus: "person.membership",
  renewalDate: "person.membership",
  // The UKCP register (`set_ukcp_registration`, held), as the Registration
  // officer sets it: `OWN_CAPABILITY` asks the UKCP file for the date and round.
  ukcpRegistered: "person.ukcp-status",
  ukcpFirstRegistered: "person.ukcp-file",
  ukcpRound: "person.ukcp-file",
} as const satisfies Partial<Record<keyof MemberUpdate, Capability>>;

/**
 * 🛑 A KEY EDITS FIELD BY FIELD. Each field it sends needs Edit on its row of
 * the matrix (`MEMBER_UPDATE_ACCESS`), and on `OWN_CAPABILITY` where that
 * names one, so a key given Name and email at Edit changes an email and
 * nothing else; a field it does not send asks for nothing, and a field the map
 * does not name is refused. It must also open the record (`opensRecord`), as
 * its reads do, or the save would land and the answer be refused. The
 * staff-email guard (`assertMayChangeStaffLogin`) refuses every key whatever
 * it holds.
 */
function assertKeyMayUpdate(actor: Actor, input: MemberUpdate): boolean {
  const keys = (Object.keys(input) as (keyof MemberUpdate)[]).filter((k) => input[k] !== undefined);
  // The address the owner is shown is the one stored (lib/plain-email.ts).
  if (input.email != null && !isPlainEmail(keyEmailOf(input.email) ?? "")) throw new ServiceError("invalid", KEY_EMAIL_REFUSED);
  if (!opensRecord(actor)) throw new ServiceError("forbidden", "You don't have access to this area");
  if (keys.length === 0) assertSection(actor, "people", "write");
  // 🛑 A KEY MAY TAKE A LISTING DOWN, NEVER PUT ONE UP: listing a person
  // publishes their name, town and a map pin, and that waits for a person in
  // Harbour, who can see whether they asked for it.
  if (input.directoryOptIn === true) throw new ServiceError("forbidden", KEY_LISTING_REFUSED);
  for (const k of keys) {
    // A tier is refused by `updateMember` in its own words.
    if ((k as string) === "tierSlug") continue;
    if (!Object.hasOwn(MEMBER_UPDATE_ACCESS, k)) throw new ServiceError("forbidden", `An API key can't change ${String(k)}.`);
    assertCan(actor, MEMBER_UPDATE_ACCESS[k as keyof typeof MEMBER_UPDATE_ACCESS], "edit");
    const own = OWN_CAPABILITY[k];
    if (own) assertCan(actor, own, "edit");
  }
  return !roleCan(actor, "people", "write");
}

export const STAFF_LISTING_REFUSED = "Only the member can list themselves in Find a therapist.";

export const KEY_LISTING_REFUSED = "An API key can take a Find a therapist listing down but can't put one up. Switch it back on in Harbour, signed in, on the person's record.";

const KEY_EMAIL_REFUSED = "An API key can set only a plain email address, in ASCII: no quotes, angle brackets or accented letters.";

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Throws unless this key may make this save on this record: its own write
 * check, and the staff-email guard on the target. The detection layer asks it
 * before holding a sign-in email change (services/api-key-guard.ts), so a
 * change the key could never make is refused, never put to its owner.
 */
export async function assertKeyMayChangeMember(actor: Actor, id: string, input: MemberUpdate): Promise<void> {
  assertKeyMayUpdate(actor, input);
  if (input.email == null || !UUID_RE.test(id)) return;
  const [target] = await db.select({ held: heldRoles }).from(members).where(and(eq(members.id, id), isNull(members.deletedAt))).limit(1);
  if (target) assertMayChangeStaffLogin(actor, rolesFrom(target.held).role, "email");
}

const STORED_STATUSES: readonly unknown[] = ["pending", "active", "lapsed", "cancelled"] satisfies NonNullable<MemberUpdate["storedStatus"]>[];

const TIER_NOT_IN_SAVE = "Use Change tier on their record to move them to another tier.";

/** Update a member's directory profile and (where present) their membership.
 *  People-write, or the one field a narrower role may set (`NARROW_UPDATES`). */
export async function updateMember(actor: Actor, id: string, input: MemberUpdate): Promise<AdminMemberRecord | null> {
  const narrow = assertMayUpdate(actor, input);
  // The PATCH body arrives as it was sent, so a tier can still be in it. Refused
  // whole: dropped in silence, the caller would take the tier as changed.
  if ("tierSlug" in input) throw new ServiceError("invalid", TIER_NOT_IN_SAVE);
  // Refused before anything is written, so a bad value never lands half a save.
  if (input.storedStatus != null && !STORED_STATUSES.includes(input.storedStatus)) throw new ServiceError("invalid", "That isn’t a membership status.");
  if (input.renewalDate != null && input.renewalDate !== "" && !(typeof input.renewalDate === "string" && isDayKey(input.renewalDate))) {
    throw new ServiceError("invalid", "The renewal date isn’t a date.");
  }
  if (!UUID_RE.test(id)) return null;
  const [existing] = await db
    .select({ id: members.id, held: heldRoles, filingState: members.filingState, directoryOptIn: members.directoryOptIn, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(members)
    .where(and(eq(members.id, id), isNull(members.deletedAt)))
    .limit(1);
  if (!existing) return null;
  // 🛑 ONLY THE MEMBER OPTS IN. Anyone else may take a listing
  // down or keep it down, never put one up: the member's own pages
  // (`updateOwnProfile`) are the one way on.
  if (input.directoryOptIn === true && !existing.directoryOptIn && actor?.id !== id) throw new ServiceError("forbidden", STAFF_LISTING_REFUSED);
  // An archived record is a dead record: People-write's screen offers no write
  // on one. A narrower role's screen cannot tell (the filing state is
  // `person.records`, which the Registration officer does not read), so the
  // refusal is here.
  if (narrow && existing.filingState === "archived") throw new ServiceError("invalid", "This record is archived.");

  // The membership the record displays: the SAME row, or a status change on a
  // rejoiner could land on an old membership while the live one carries on.
  // Read before any write so the refusal below refuses the whole save.
  const [ms] = await db
    .select({
      id: memberships.id,
      status: memberships.status,
      renewalType: memberships.renewalType,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      cancelAt: memberships.cancelAt,
      currentPeriodEnd: memberships.currentPeriodEnd,
    })
    .from(memberships)
    .where(eq(memberships.memberId, id))
    .orderBy(currentMembershipFirst(new Date()))
    .limit(1);
  // 🛑 ENDING A MEMBERSHIP STRIPE IS STILL CHARGING IS STRIPE'S TO DO
  // (`stripeCollects`): this write calls nobody, so the next paid invoice would
  // undo it with a new year and a receipt.
  if (ms && input.storedStatus && STRIPE_ENDS_STATUSES.includes(input.storedStatus) && stripeCollects(ms)) {
    throw new ServiceError("invalid", STATUS_FOLLOWS_STRIPE);
  }

  const patch: Record<string, unknown> = {};
  // Email is what the member signs in with, so a change here is an access change,
  // not a profile edit: it is validated, checked for a clash against every other
  // live member, and audited under its own action rather than folded into
  // "profile edited".
  let emailChanged = false;
  let previousEmail: string | null = null;
  if (input.email != null) {
    const email = input.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new ServiceError("invalid", "That doesn’t look like an email address.");
    const [clash] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.email, email), ne(members.id, id), isNull(members.deletedAt)))
      .limit(1);
    if (clash) throw new ServiceError("invalid", "Another member already uses that email address.");
    const [current] = await db.select({ email: members.email }).from(members).where(eq(members.id, id)).limit(1);
    if (current && current.email !== email) {
      previousEmail = current.email;
      // A reset link follows the address, so changing a staff record's email
      // is signing in as them (services/staff-logins.ts).
      assertMayChangeStaffLogin(actor, rolesFrom(existing.held).role, "email");
      patch.email = email;
      emailChanged = true;
    }
  }
  if (input.name != null && input.name.trim()) {
    const name = tidyName(input.name.trim());
    patch.fullName = name;
    // WRITE-ONLY. Splitting on the last space is the assumption §75 rejects; it
    // keeps the legacy columns populated for code that has not moved, and dies
    // with them. Never use it to display a name.
    const legacy = splitLegacyName(name);
    patch.firstName = legacy.firstName;
    patch.lastName = legacy.lastName;
  }
  if (input.legalName != null) patch.legalName = input.legalName.trim() || null;
  if (input.pronouns != null) patch.pronouns = input.pronouns.trim() || null;
  if (input.pronounsPublic != null) patch.pronounsPublic = input.pronounsPublic;
  if (input.accessNeeds != null) patch.accessNeeds = input.accessNeeds.trim() || null;
  if (input.registeredWith != null || input.memberOf != null) {
    // Written only when they differ from what is held, so a save of the
    // listing's other fields doesn't audit an untouched list.
    const [held] = await db
      .select({ registeredWith: members.registeredWith, memberOf: members.memberOf, ukcpNumber: members.ukcpNumber, ukcpRegistered: members.ukcpRegistered })
      .from(members)
      .where(eq(members.id, id))
      .limit(1);
    if (held && input.registeredWith != null) {
      // 🛑 UKCP THROUGH THE SOCIETY STAYS TICKED: `ukcpRegistered` decides it, not the list.
      const cols = registersColumns(input.registeredWith, input.ukcpRegistered ?? held.ukcpRegistered);
      if (JSON.stringify(cols.registeredWith) !== JSON.stringify(cleanRegisteredWith(held.registeredWith))) {
        patch.registeredWith = cols.registeredWith;
        patch.accreditation = cols.accreditation;
      }
      if ((cols.ukcpNumber ?? null) !== (held.ukcpNumber ?? null)) patch.ukcpNumber = cols.ukcpNumber;
    }
    if (held && input.memberOf != null) {
      const memberOf = cleanMemberOf(input.memberOf);
      if (JSON.stringify(memberOf) !== JSON.stringify(cleanMemberOf(held.memberOf))) patch.memberOf = memberOf;
    }
  }
  if (input.town != null) patch.town = tidyLocation(input.town);
  // 🛑 CANONICAL, THE SAME WAY THE ACCOUNT PAGE WRITES IT: `storedCountry` is
  // the one writer both call. Otherwise the Country facet, the map's grouping
  // and the Members-by-country report file one person under two headings
  // ("UK", "United Kingdom") depending on who last touched the record.
  if (input.country != null) patch.country = storedCountry(input.country);
  if (input.bio != null) patch.bio = input.bio.trim() || null;
  if (input.tradingName != null) patch.tradingName = input.tradingName.trim() || null;
  if (input.website != null) {
    // 🛑 THE MEMBER'S OWN RULE (services/account.ts): an address nobody outside
    // could reach never saves, as the monthly checker fetches it from inside
    // the box. One already stored is let stand, so an old entry doesn't block
    // the rest of the listing.
    const [had] = await db.select({ website: members.website }).from(members).where(eq(members.id, id)).limit(1);
    const stored = new Set(websiteList(had?.website ?? "").map((u) => u.toLowerCase()));
    const bad = websiteProblems(input.website).filter((p) => !stored.has(p.url.toLowerCase()));
    if (bad.some((p) => p.problem === "malformed")) throw new ServiceError("invalid", `That website address doesn’t look right: ${bad[0]!.url}`);
    if (bad.length > 0) throw new ServiceError("invalid", `That website isn’t one the public can reach: ${bad[0]!.url}`);
    patch.website = normaliseWebsites(input.website);
  }
  if (input.languages != null) patch.languages = normalizeLanguages(input.languages) || null;
  if (input.phone != null) patch.phone = input.phone.trim() || null;
  if (input.address != null) patch.address = input.address.trim() || null;
  if (input.addressLine2 != null) patch.addressLine2 = input.addressLine2.trim() || null;
  // Their own postcode. Same treatment as a practice address (validated, geocoded
  // only when it moves) because it feeds the same map and the same "near me"
  // search.
  if (input.postcode != null) {
    const raw = input.postcode.trim();
    if (raw === "") patch.postcode = null;
    else {
      const postcode = normalisePostcode(raw);
      if (!isStorablePostcode(postcode)) throw new ServiceError("invalid", "That postcode doesn’t look right.");
      patch.postcode = postcode;
    }
  }

  // WHAT PLACES THEM ON THE MAP — postcode if they have one, otherwise town,
  // resolved in ONE place shared with the member's own pages so the two cannot
  // drift apart. See services/home-address.ts.
  Object.assign(
    patch,
    await homeCoordinatePatch(id, {
      postcode: input.postcode !== undefined ? (patch.postcode as string | null) : undefined,
      town: input.town !== undefined ? (patch.town as string | null) : undefined,
      country: input.country !== undefined ? (patch.country as string | null) : undefined,
    }),
  );

  if (input.workEmail != null) patch.workEmail = input.workEmail.trim() || null;
  if (input.settings != null) patch.settings = input.settings;
  if (input.clientTypes != null) patch.clientTypes = input.clientTypes;
  if (input.workTypes != null) patch.workTypes = input.workTypes;
  // THE DIRECTORY INVARIANT, staff side (see services/work-locations.ts). Same
  // rule as the member's own editor, but the whole PATCH is refused rather than
  // partly applied: the admin form is a controlled React form, so nothing is lost
  // — the values stay on screen and the message names the fix.
  if (input.directoryOptIn != null) {
    if (input.directoryOptIn) {
      // 🛑 THE TIER FIRST, AND STAFF ARE NOT AN EXCEPTION TO IT. A member on a
      // tier with `directory_listing_included` off cannot be listed by anybody,
      // themselves or the office: the public predicate would filter the entry
      // straight back out, so a staff member who could tick this would be
      // ticking a box that publishes nothing and then telling a student they
      // were listed. Same answer as the member's own page:
      // services/directory-eligibility.ts owns the rule.
      if (!(await mayListInDirectory(id))) throw new ServiceError("invalid", DIRECTORY_TIER_EXCLUDED_ADMIN);
      // Read the postcode as it will be AFTER this patch, so setting a postcode and
      // opting in in one save works.
      const pendingPostcode = patch.postcode === undefined ? undefined : patch.postcode === null ? "" : String(patch.postcode);
      const reason = await reasonCannotListInDirectory(id, pendingPostcode === undefined ? {} : { homePostcode: pendingPostcode });
      if (reason) throw new ServiceError("invalid", reason);
    }
    patch.directoryOptIn = input.directoryOptIn;
  }
  if (input.ukcpRegistered != null) patch.ukcpRegistered = input.ukcpRegistered;
  // The UKCP register. A date as UKCP holds it: a real day, and not one still
  // to come. Null clears it.
  if (input.ukcpFirstRegistered !== undefined) {
    const raw: unknown = input.ukcpFirstRegistered;
    const day = typeof raw === "string" ? raw.trim() || null : raw;
    if (day !== null) {
      if (typeof day !== "string" || !isDayKey(day)) throw new ServiceError("invalid", "That isn’t a date.");
      if (day > londonDayKey(new Date())) throw new ServiceError("invalid", "The first registration date can’t be in the future.");
    }
    patch.ukcpFirstRegistered = day;
  }
  if (input.ukcpRound !== undefined) {
    if (!isUkcpRound(input.ukcpRound)) throw new ServiceError("invalid", "The round is June or October.");
    patch.ukcpRound = input.ukcpRound;
  }
  // Membership fields (only if the member has a membership row), on the row
  // read above.
  const membershipChanged: string[] = [];
  const mp: Record<string, unknown> = {};
  if (ms) {
    if (input.storedStatus && input.storedStatus !== ms.status) {
      mp.status = input.storedStatus;
      membershipChanged.push("status");
    }
    // `current_period_end` is an INSTANT, not the last day of the membership:
    // Stripe writes `SubscriptionItem.current_period_end`, an arbitrary time of
    // day, and we store it verbatim; `introductoryEnd` keeps the approval's time
    // of day for a granted free year. The date the office types is the day the
    // renewal FALLS DUE, the first day of the next period, which is why the
    // record's Paid to is the day BEFORE it (`paidToKey`).
    //
    // 🛑 UTC MIDNIGHT on the typed day, read back as a London day
    // (`renewalDayKey`): 00:00 on that day in GMT and 01:00 on it in BST, so the
    // record shows the day that was typed in both, and
    // tests/integration/renewal-london-day.integration.test.ts holds it there.
    // London midnight would be an hour truer in BST and gains nothing at the day
    // resolution every screen shows; the hour runs in the member's favour.
    if (input.renewalDate !== undefined) {
      const periodEnd = input.renewalDate ? new Date(`${input.renewalDate}T00:00:00Z`) : null;
      // Compared as the DAY the record shows (`renewalDate` in getMemberForAdmin),
      // because Stripe's instants carry a time of day: an untouched date saved
      // back would otherwise rewrite the instant and audit a change nobody made.
      const shown = ms.currentPeriodEnd ? renewalDayKey(ms.currentPeriodEnd) : "";
      if ((input.renewalDate || "") !== shown) {
        mp.currentPeriodEnd = periodEnd;
        membershipChanged.push("currentPeriodEnd");
      }
    }
  }

  // 🛑 THE WRITES AND THEIR AUDIT ARE ONE TRANSACTION: a save that fails part
  // way leaves nothing written, and one that lands is in Activity. Which FIELDS
  // changed, not their values: the audit answers "who touched this record and
  // what kind of thing did they change", and copying personal data into a
  // second table would mean erasure has two places to reach.
  const changedFields = Object.keys(patch);
  let emailAuditId: string | undefined;
  const mailingList = emailChanged && previousEmail ? await import("./mailchimp-sync.js") : null;
  const audience = mailingList ? await mailingList.formerAddressAudience(previousEmail!, patch.email as string) : null;
  // A change of case alone is the same inbox: its confirmation and links stand.
  const addressMoved = emailChanged && previousEmail?.trim().toLowerCase() !== patch.email;
  await db.transaction(async (tx) => {
    if (input.trainedInstitutionIds != null || input.currentInstitutionIds != null) {
      await replaceMemberAffiliations(id, input.trainedInstitutionIds ?? [], input.currentInstitutionIds ?? [], tx);
    }
    if (emailChanged && previousEmail) {
      const [current] = await tx.select({ email: members.email }).from(members).where(eq(members.id, id)).for("update");
      if (current?.email !== previousEmail) throw new ServiceError("invalid", "The sign-in email changed. Reload this record.");
      if (audience) await mailingList!.rememberFormerAddress(tx, audience, id, previousEmail);
    }
    // The old address's confirmation says nothing about a new one.
    const unproved = addressMoved ? { emailVerifiedAt: null } : {};
    if (changedFields.length > 0) await tx.update(members).set({ ...patch, ...unproved, updatedAt: new Date() }).where(eq(members.id, id));
    // A link sent to the old address must not outlive it.
    if (addressMoved) await tx.delete(passwordResetTokens).where(and(eq(passwordResetTokens.memberId, id), inArray(passwordResetTokens.purpose, ["reset", "set-password", "welcome", "verify", "confirm-address", "restore"])));
    if (ms && membershipChanged.length > 0) await tx.update(memberships).set({ ...mp, updatedAt: new Date() }).where(eq(memberships.id, ms.id));
    const { recordAuditIn } = await import("./audit.js");
    // An email change gets its own verb: "who changed this member's sign-in
    // address" is a different question from "who edited their profile", and it's
    // the one asked after a lockout. Still no values, same reason as above.
    if (emailChanged) emailAuditId = await recordAuditIn(tx, { actor, action: "member.email_changed", subjectId: id });
    const rest = changedFields.filter((k) => k !== "email");
    // The training institutions live in their own table, so they are named
    // here rather than in `patch`.
    if (input.trainedInstitutionIds != null) rest.push("trainedInstitutionIds");
    if (input.currentInstitutionIds != null) rest.push("currentInstitutionIds");
    // The one value kept: the name it had, when the name changed. A name is
    // what the entry's own label keeps anyway, and a renamed public profile
    // has to be put back to something.
    const renamed = patch.fullName !== undefined && patch.fullName !== existing.fullName;
    if (rest.length > 0) await recordAuditIn(tx, { actor, action: "member.profile_updated", subjectId: id, detail: { fields: rest, ...(renamed ? { previousName: nameOf(existing) } : {}) } });
    // The membership's own entry, on the same terms: which fields, never their
    // values, and only those the save actually changed.
    if (membershipChanged.length > 0) await recordAuditIn(tx, { actor, action: "member.membership_updated", subjectId: id, detail: { fields: membershipChanged } });
  });
  if (audience) await mailingList!.archiveFormerAddresses(id);
  // Committed: the superadmins are told when it is a staff member's sign-in.
  if (emailChanged) {
    const { announceAudit } = await import("./audit.js");
    void announceAudit(emailAuditId, "member.email_changed", { alsoTo: previousEmail ? [previousEmail] : [] });
  }
  // The old address is told, as when the member changes it themselves.
  if (emailChanged) {
    const { noticeOldAddress, sendAddressConfirm } = await import("./email-change.js");
    await noticeOldAddress({ memberId: id, firstName: existing.firstName, oldEmail: previousEmail, newEmail: patch.email as string });
    // And the new one is asked to confirm it: a free-year applicant by their own
    // email, never both. Not for a change of case alone. Sent after the save has
    // answered, so a stalled mail service adds no second wait to it.
    if (addressMoved) {
      const { resendVerifyAfterAddressChange } = await import("./free-year.js");
      if (!(await resendVerifyAfterAddressChange(id))) void sendAddressConfirm(id);
    }
  }
  // A corrected round moves the renewals the member can still edit with it,
  // and a corrected date or round makes each the kind its year now is.
  if (patch.ukcpRound !== undefined || patch.ukcpFirstRegistered !== undefined) {
    const { followKindCorrection, followRoundCorrection } = await import("./accreditation.js");
    if (patch.ukcpRound !== undefined) await followRoundCorrection(id, patch.ukcpRound as UkcpRound);
    await followKindCorrection(id);
  }

  return getMemberForAdmin(actor, id);
}

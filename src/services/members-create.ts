import { eq } from "drizzle-orm";
import { registersFromLegacy, throughSociety } from "../lib/member-options.js";
import { db } from "../db/client.js";
import { placeHomeAddress } from "./home-address.js";
import { splitLegacyName } from "../lib/member-name.js";
import { storedCountry } from "../lib/countries.js";
// No `authCredentials` here: staff issue a reset link and never set a password
// (#209), so nothing in this file writes a credential.
import { members, membershipTiers, memberships } from "../db/schema/index.js";
import { assertSection, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { withUniqueRetry } from "./db-retry.js";
import { assertEventsChange } from "./event-access.js";
import { setStaffRoles } from "./staff-roles.js";
import { isStorablePostcode, normalisePostcode } from "../lib/work-locations.js";
import { isStaffRole, OFFERED_STAFF_ROLES, type StaffRole } from "../lib/capabilities.js";
import { STAFF_LISTING_REFUSED, EMAIL_RE } from "./members-update.js";

// Making a person: from a settling payment (`findOrCreateMemberByEmail`) and
// from the admin "Add person" flow (`createMember`). Re-exported by
// services/members.ts.

/**
 * Find a member by email, or create a minimal account (no credential, no
 * membership) — used when a guest purchase settles: the account materialises
 * from the payment so access can attach to it. A journal purchase offers
 * them a password link (sendPurchaseAccessLink). Not an authz surface: internal to
 * settlement flows.
 */
export async function findOrCreateMemberByEmail(email: string, fullName?: string | null): Promise<{ id: string; created: boolean }> {
  const normalised = email.trim().toLowerCase();
  const [existing] = await db.select({ id: members.id }).from(members).where(eq(members.email, normalised)).limit(1);
  if (existing) return { id: existing.id, created: false };
  // The name as given, in one field (§75). The pair below is the dying mirror.
  const name = (fullName ?? "").trim() || normalised.split("@")[0] || "Reader";
  const legacy = splitLegacyName(name);
  const firstName = legacy.firstName || name;
  const lastName = legacy.lastName;
  // Assign a directory slug on creation so the member is addressable without a
  // later backfill (the WP backfill only covers members that already existed).
  const { mintMemberSlug } = await import("./directory.js");
  // Re-mint the slug if a concurrent create takes it (members_slug_unique → 23505).
  // A concurrent create may take the ADDRESS instead (two payments by one new
  // buyer settling together, members_email_unique): the retry then finds theirs.
  const row = await withUniqueRetry(async (attempt) => {
    if (attempt > 0) {
      const [made] = await db.select({ id: members.id }).from(members).where(eq(members.email, normalised)).limit(1);
      if (made) return { ...made, existed: true };
    }
    const slug = await mintMemberSlug(firstName, lastName);
    const [r] = await db
      .insert(members)
      // 🛑 NOT CONSENTING, AND FILED AS A CONTACT, like a guest who books an
      // event (services/events.ts). Buying an article is not agreeing to
      // marketing, and the column defaults (`marketing_opt_in` true, filing
      // `member`) say otherwise. Every person shows in People, and so in every
      // audience, so the defaults would be a send.
      .values({ email: normalised, fullName: name, firstName, lastName, slug, directoryOptIn: false, marketingOptIn: false, filingState: "contact" })
      .returning({ id: members.id });
    return { id: r!.id, existed: false };
  });
  return { id: row.id, created: !row.existed };
}

export type NewMemberInput = {
  /** What the Society calls them — ONE field (§75). */
  name?: string;
  email: string;
  // Profile (all optional).
  accreditation?: string;
  town?: string;
  settings?: string[];
  clientTypes?: string[];
  workTypes?: string[];
  bio?: string;
  phone?: string;
  address?: string;
  addressLine2?: string;
  /** Their own postcode, which places them on the map once they list
   *  themselves. */
  postcode?: string;
  workEmail?: string;
  ukcpRegistered?: boolean;
  // Membership — a tier creates the membership so the member appears in People.
  tierSlug?: string | null;
  status?: string | null;
  renewalDate?: string;
  // Access (optional) — staff roles, each of which requires superadmin. No
  // `password`: creating an account with one leaves the office holding a
  // working credential. New members and new admins alike get in from a link
  // they complete themselves.
  roles?: string[];
  /** Residence country — part of the home address, and what disambiguates a
   *  town geocode when there is no postcode. */
  country?: string;
};

const MEMBERSHIP_STATUSES = ["pending", "active", "lapsed", "cancelled"] as const;

/** Create a member from the admin "Add person" flow. Validates name + email,
 *  sets the chosen profile fields, and — when a tier is picked — creates the
 *  matching membership (so it shows in People). No silent default membership.
 *  People-write only. */
export async function createMember(actor: Actor, input: NewMemberInput, opts: { id?: string } = {}): Promise<{ id: string }> {
  assertSection(actor, "people", "write");
  return addPerson(actor, input, opts);
}

/** The event editor's new speaker (services/event-new-speaker.ts): Add person
 *  with a name and an email and nothing else, for whoever may change events,
 *  People at Edit or not. 🛑 It takes the two fields by name, so no tier, role
 *  or contact detail can ride in on it. */
export async function createSpeakerContact(actor: Actor, speaker: { name: string; email: string }, eventId?: string | null): Promise<{ id: string }> {
  assertEventsChange(actor);
  // An address's longest, as a guest speaker's is held to (events-fields.ts).
  if (speaker.email.trim().length > 254) throw new ServiceError("invalid", "That email address is too long.");
  return addPerson(actor, { name: speaker.name, email: speaker.email }, { eventId });
}

/** What both do once their own gate has passed. */
async function addPerson(actor: Actor, input: NewMemberInput, opts: { id?: string; eventId?: string | null } = {}): Promise<{ id: string }> {
  // No listing field on NewMemberInput: only the member opts in. A caller that
  // sends one anyway is refused rather than quietly ignored.
  if ((input as { directoryOptIn?: unknown }).directoryOptIn === true) throw new ServiceError("forbidden", STAFF_LISTING_REFUSED);
  // ONE name (§75).
  const name = (input.name ?? "").trim();
  const legacy = splitLegacyName(name);
  const firstName = legacy.firstName;
  const lastName = legacy.lastName;
  const email = (input.email ?? "").trim().toLowerCase();
  if (!name) throw new ServiceError("invalid", "A name is required.");
  if (!EMAIL_RE.test(email)) throw new ServiceError("invalid", "A valid email address is required.");
  const [existing] = await db.select({ id: members.id }).from(members).where(eq(members.email, email)).limit(1);
  if (existing) throw new ServiceError("invalid", "A member with that email already exists.");

  // Access: every staff role asked for can only be granted by a superadmin, as
  // on the record (`setMemberRoles`): no escalation via creation. "member" is
  // no access, so it asks for nothing.
  if (input.roles !== undefined && !Array.isArray(input.roles)) throw new ServiceError("invalid", "Unknown role.");
  const asked: unknown[] = (input.roles ?? []).filter((r) => r !== "member");
  if (asked.length > 0) assertSuperadmin(actor);
  const staff = asked.filter((r): r is StaffRole => typeof r === "string" && isStaffRole(r));
  if (staff.length !== asked.length) throw new ServiceError("invalid", "Unknown role.");
  // A role of a module that is off here (lib/modules.ts) is not given.
  if (staff.some((r) => !OFFERED_STAFF_ROLES.includes(r))) throw new ServiceError("invalid", "That role isn’t available here.");
  const roles = [...new Set(staff)];

  // Resolve the tier up front so an unknown slug fails before any writes.
  let tier: { id: string } | null = null;
  let membershipStatus: (typeof MEMBERSHIP_STATUSES)[number] = "active";
  if (input.tierSlug) {
    const [t] = await db.select({ id: membershipTiers.id }).from(membershipTiers).where(eq(membershipTiers.slug, input.tierSlug)).limit(1);
    if (!t) throw new ServiceError("invalid", "Unknown membership tier.");
    tier = t;
    membershipStatus = MEMBERSHIP_STATUSES.includes((input.status ?? "") as (typeof MEMBERSHIP_STATUSES)[number]) ? (input.status as (typeof MEMBERSHIP_STATUSES)[number]) : "active";
  }

  // Their own postcode: validated here and geocoded BEFORE the transaction opens —
  // a network call inside a transaction holds a row lock for as long as the lookup
  // takes, and postcodes.io is not ours to depend on for that.
  let postcode: string | null = null;
  if (input.postcode?.trim()) {
    postcode = normalisePostcode(input.postcode);
    if (!isStorablePostcode(postcode)) throw new ServiceError("invalid", "That postcode doesn’t look right.");
  }
  // Postcode if there is one, else town + country — the same rule every other
  // address follows (lib/work-locations.ts isPlaceable; services/home-address.ts
  // is the one implementation). Without the town half, a new international
  // member could be created but never listed. The placed country comes back
  // with the coordinates, so the record is born in one country, not two.
  // Canonical here too, so the query the geocoder is asked and the string the
  // row stores are the same country — "UK, Bergen" is a worse question to ask
  // Nominatim than "United Kingdom, Bergen", and a record whose pin was found
  // by one spelling and filed under another is the drift this prevents.
  const placed = await placeHomeAddress({ postcode, town: input.town?.trim() || null, country: storedCountry(input.country) });

  const { mintMemberSlug } = await import("./directory.js");
  // The member + optional membership are one atomic unit: a failure partway
  // must never leave a member with no tier. Re-mint the slug and retry the whole
  // unit if a concurrent create takes it (members_slug_unique /
  // members_email_unique → 23505).
  const id = await withUniqueRetry(async () => {
    const slug = await mintMemberSlug(firstName, lastName);
    return db.transaction(async (tx) => {
      const [r] = await tx
        .insert(members)
        .values({
          // An id chosen ahead (`create_person` counts it toward the key's
          // cap on people before anyone is made); the default otherwise.
          ...(opts.id ? { id: opts.id } : {}),
          email,
          fullName: name,
          firstName: firstName || name,
          lastName,
          slug,
          accreditation: input.accreditation?.trim() || null,
          registeredWith: registersFromLegacy(input.accreditation),
          town: input.town?.trim() || null,
          // 🛑 The country goes in the insert, not only into the geocoder
          // query above, or every member created here lands with a blank
          // country however carefully it was typed.
          //
          // It matters beyond tidiness. `country` is a directory facet, it is a
          // column of the portable export, and for the substantial minority of
          // members with a town and no postcode it is half of the only address
          // the Society holds. A bare town also geocodes by luck: Trondheim has
          // one obvious answer, Cambridge does not.
          //
          // Canonical, through the writer the account page also uses — see
          // `storedCountry` and the note on the edit path (`updateMember`,
          // members-update.ts).
          country: storedCountry(input.country),
          phone: input.phone?.trim() || null,
          address: input.address?.trim() || null,
          addressLine2: input.addressLine2?.trim() || null,
          workEmail: input.workEmail?.trim() || null,
          postcode,
          ...placed,
          settings: input.settings ?? [],
          clientTypes: input.clientTypes ?? [],
          workTypes: input.workTypes ?? [],
          bio: input.bio?.trim() || null,
          // Never listed at birth: only the member opts in (`updateOwnProfile`).
          directoryOptIn: false,
          // UKCP through the Society is the UKCP module's (lib/modules.ts).
          ukcpRegistered: throughSociety(input.ukcpRegistered),
          // Not opted in: the form asks nothing, and the column default
          // (`true`) would be consent with nothing on record. They opt in
          // themselves from /email-preferences.
          marketingOptIn: false,
          // THE FILING STATE, from the one rule migration 0115 wrote down: "a
          // contact is somebody with NO membership, ever". Every path that
          // mints a person sets it (a non-member booking in services/events.ts,
          // the seed) rather than trusting the column default, `member`. The
          // People headline counts contacts separately (§29), so a wrong value
          // is a wrong number on the screen, not just an odd row.
          filingState: tier ? "member" : "contact",
        })
        .returning({ id: members.id });
      const memberId = r!.id;
      if (roles.length > 0) await setStaffRoles(tx, memberId, roles);
      // No credential is written here, ever. A new member gets in by choosing
      // their own password from a link — see the note on `roles` in NewMemberInput.
      if (tier) {
        await tx.insert(memberships).values({
          memberId,
          tierId: tier.id,
          status: membershipStatus,
          renewalType: "manual",
          startedAt: new Date(),
          // UTC midnight on the typed day, which reads back as that day in
          // London: the reasoning is on the same write in `updateMember`.
          currentPeriodEnd: input.renewalDate ? new Date(`${input.renewalDate}T00:00:00Z`) : null,
        });
      }
      return memberId;
    });
  });
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "member.created", subjectId: id, subjectLabel: name, detail: tier ? { membership: membershipStatus } : opts.eventId ? { eventId: opts.eventId } : undefined });
  // A grant at creation is recorded as the record's own grant is
  // (`setMemberRoles`): it hands someone access to every member's data.
  if (roles.length > 0) await recordAudit({ actor, action: "member.role_changed", subjectId: id, subjectLabel: name, detail: { from: "member", to: roles } });
  return { id };
}

// 🛑 Staff never set a member's password. A staff-set password is a working
// credential in the office's hands, and forcing a change on first use only
// makes it the same one-time secret as a reset link, carried by voice. Staff
// issue a link instead: `issueAdminResetLink` in services/password-reset.ts,
// which is audited and whose consumption ends every session on the account.

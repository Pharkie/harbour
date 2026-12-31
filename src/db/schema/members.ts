import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import type { MembershipEntry, RegisteredEntry } from "../../lib/member-options.js";
import { UKCP_ROUNDS } from "../../lib/registration-cycle.js";

/** `members.wp_imported`: the WordPress values the last members import brought
 *  in, as it mapped them (null where WordPress held none), and when. */
export type WpImportedValues = {
  at: string;
  firstName: string | null;
  lastName: string | null;
  bio: string | null;
  town: string | null;
  country: string | null;
  postcode: string | null;
};

/**
 * Members, membership tiers, and the membership lifecycle.
 *
 * Invariants carried from tech-design.md:
 *  - one canonical member per email (matching key across the whole app);
 *  - at most one ACTIVE membership per member (no WCS-style lapsed+current duplication);
 *  - manual/honorary members modelled as a tier with no recurring billing;
 *  - soft-delete with GDPR erasure (cascades within this DB, journal included).
 */

/**
 * The FILING state of a person's record — not their membership status.
 *
 * `member` holds or has held a membership. `archived` is a member filed away:
 * out of the directory, out of every mailing, sign-in disabled, out of the
 * headline figures — but the record is kept in full and stays findable by
 * staff. `contact` never had a membership at all.
 *
 * 🛑 ARCHIVED IS NOT "FORMER MEMBER" and must never be described as erased,
 * deleted or removed. An archived record still holds the person's name, address
 * and history, so it does not answer an erasure request. That is a compliance
 * distinction, not a wording preference (design Rev B §29).
 */
export const memberFilingState = pgEnum("member_filing_state", ["member", "archived", "contact"]);

/** UKCP's two rounds, June and October (docs/ukcp-reaccreditation.md). */
export const ukcpRound = pgEnum("ukcp_round", UKCP_ROUNDS);

// Scoped staff roles (see lib/capabilities.ts). The Postgres type also holds
// `exco`, dormant and absent from this list, because an enum value cannot be
// cleanly dropped. `registration_officer` and `registration_admin` are two
// distinct roles.
export const memberRole = pgEnum("member_role", ["member", "superadmin", "events_admin", "journal_admin", "emails_admin", "registration_admin", "website_editor", "conference_organiser", "treasurer", "registration_officer", "circular_editor", "committee_overview"]);

export const members = pgTable(
  "members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Provenance for the WP migration (e.g. "wp:user:123"); idempotent re-import. */
    sourceRef: text("source_ref"),
    /** What the WordPress members import last brought in for the five fields
     *  Harbour may keep, and when (scripts/migrate/import-wp-members-write.ts,
     *  `planProfileKeeps`). Null for a member it has never written. */
    wpImported: jsonb("wp_imported").$type<WpImportedValues>(),
    /** The record's FILING state — see memberFilingState. Not the membership
     *  status: a member who lapsed last week is still `member` here until
     *  somebody (or the job, 24 months on) files them away. */
    filingState: memberFilingState("filing_state").notNull().default("member"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Null means the automatic job did it; a person means a human did. */
    archivedBy: uuid("archived_by"),
    archivedReason: text("archived_reason"),
    /** Canonical, lower-cased, unique. Matching key for auth and the folded-in journal. */
    email: text("email").notNull(),
    /** 🛑 DYING PAIR. `first_name`/`last_name` assumes a shape of person: it
     *  fails mononyms, family-name-first orders, multiple family names, and
     *  anyone whose everyday name is not their legal one (§75). `fullName` is
     *  the truth; these two are a derived mirror, to be dropped once nothing
     *  reads them. Read names through `nameOf()` in lib/member-name.ts, never off
     *  these directly, and never add a new read of them. */
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    /** What the Society calls them: letters, email, the directory. ONE field,
     *  written however the name works. Nullable only through the expand phase —
     *  see the migration for why it is not NOT NULL yet. */
    fullName: text("full_name"),
    /** The legal name, used ONLY where a form requires it: Gift Aid, HMRC, UKCP.
     *  Private, always. NULL is the normal state — most members' two names are
     *  the same, and a distinction that applies to a minority is a disclosure,
     *  not a field (§82). Changing one never changes the other. */
    legalName: text("legal_name"),
    /**
     * The member's UKCP registration number, as they give it.
     *
     * 🛑 A DISPLAY FACT, NOT A FILTER. `accreditation` already answers "is this
     * person UKCP-registered?" and is what the directory facets on; this is the
     * number, which nobody searches by. It exists so a prospective client can
     * check the member against UKCP's own public register — which is where it is
     * already published, so showing it on a listing the member chose to have
     * discloses nothing new.
     *
     * Public on the member's Find a therapist listing when they are listed, a
     * private stored fact otherwise. Distinct from `ukcpRegistered` below, which
     * is the staff-managed gate for registering THROUGH the Society.
     *
     * 🛑 NO WORDPRESS SOURCE — it starts empty for everybody and is filled by
     * self-service. See the migration and docs/wp-member-data-sources.md.
     */
    ukcpNumber: text("ukcp_number"),
    /** Free text, not a picker: a four-option select is a smaller wrong answer
     *  than no field at all. From the MEMBER (asked on their account), blank by
     *  default, and an empty one is never rendered — no "Not set" row (§67). */
    pronouns: text("pronouns"),
    /** The member's choice to show pronouns in their directory listing (§77). */
    pronounsPublic: boolean("pronouns_public").notNull().default(false),
    /** Private free text, staff-visible, attached to the PERSON — acted on when
     *  they book an event or the office writes to them (§82). This is what makes
     *  an access need actionable: an anonymous monitoring answer gets nobody a
     *  hearing loop. */
    accessNeeds: text("access_needs"),
    /** Readable public-directory URL slug (e.g. "jane-smith"), derived from the
     *  name and de-duplicated with -2, -3…. Unique where set; the public profile
     *  resolves by this, not the UUID. Nullable: a member only needs one to be
     *  directory-listable (backfilled for the migrated population). */
    slug: text("slug"),
    bio: text("bio"),
    avatarPath: text("avatar_path"),
    /** The photograph an event bills this person with, uploaded once and reused
     *  at every event they speak at or host. Never the profile photo above. */
    speakerPhotoPath: text("speaker_photo_path"),
    /** Set when the speaker photo is a copy of the profile photo: the staff
     *  member who confirmed the person's permission, and when. Null otherwise. */
    speakerPhotoPermissionBy: uuid("speaker_photo_permission_by").references((): AnyPgColumn => members.id, { onDelete: "set null" }),
    speakerPhotoPermissionAt: timestamp("speaker_photo_permission_at", { withTimezone: true }),
    /** Their paragraph as a speaker or host: one per person, the same at every event. */
    speakerBio: text("speaker_bio"),
    /** The member's own answer to "Show my photo on the committee page". Only
     *  read while they hold a committee appointment; staff never set it. */
    showCommitteePhoto: boolean("show_committee_photo").notNull().default(false),
    /** The single accreditation the previous app version reads (UKCP/BACP/Other).
     *  EXPAND-CONTRACT: written from `registeredWith` (`legacyAccreditation`)
     *  until a later release drops it; nothing in this version reads it to decide. */
    accreditation: text("accreditation"),
    /** Find a Therapist's "Registered with" (lib/member-options.ts, REGISTERS).
     *  UKCP's number is `ukcpNumber`. */
    registeredWith: jsonb("registered_with").$type<RegisteredEntry[]>().notNull().default(sql`'[]'::jsonb`),
    /** Find a Therapist's "Member of" (MEMBERSHIP_BODIES). */
    memberOf: jsonb("member_of").$type<MembershipEntry[]>().notNull().default(sql`'[]'::jsonb`),
    /** Holds UKCP registration *administered by the Society* — the authoritative,
     *  staff-managed gate for the annual UKCP registration renewal through the Society. Distinct
     *  from the free-text `accreditation` directory field (which is self-described
     *  and tied to directory opt-in). Default off; set on the member's admin record. */
    ukcpRegistered: boolean("ukcp_registered").notNull().default(false),
    /** THE UKCP REGISTER: when they first registered with UKCP and which round
     *  they belong to, both set by the Registration Officer from UKCP's records
     *  (the UKCP file). Their five-year re-accreditation years are computed from
     *  the two (lib/registration-cycle.ts), never stored. Null date: not loaded
     *  yet, and no five-year year until it is. */
    ukcpFirstRegistered: date("ukcp_first_registered"),
    ukcpRound: ukcpRound("ukcp_round").notNull().default("june"),
    /** "You work with": three independent axes, each a directory facet.
     *  Setting: in person / online. Client types: who the work is with. Work
     *  types: what's offered (therapy, supervision, …). */
    settings: jsonb("settings").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    clientTypes: jsonb("client_types").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    workTypes: jsonb("work_types").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** ── Home address ────────────────────────────────────────────────────────
     *  One address, not a field beside it. `town` is the town/city line;
     *  `postcode` is UK-only; `country` is the structured residence. Everything
     *  that needs a place — the directory row, the map geocode, the generated
     *  bio, the search — reads these, so there is nowhere else for a place to
     *  hide.
     *
     *  The town stays a stored column rather than being derived from the
     *  postcode: a member outside the UK has no postcode, and the town is their
     *  only place data. */
    town: text("town"),
    /** Country of residence (e.g. "United Kingdom", "Greece") — the structured,
     *  member-set field that powers the public directory's Country facet. Distinct
     *  from membership *type* (UK/International), which is the billing tier.
     *  Editable in the self-service profile. */
    country: text("country"),
    /** ── Where the address PLACES them, as the geocoder said ─────────────────
     *  🛑 DERIVED, NEVER EDITED. Written by every home-address geocode
     *  (services/home-address.ts) and by the backfill, from the postcode
     *  service's answer or Nominatim's; NULL when nothing placed. Every
     *  screen that asks "which country is this member in" — the People
     *  Country facet, the map, the Members-by-country report, the record, the
     *  directory — reads THIS in preference to `country`, and falls back to
     *  what they typed only when this is null. A wrong value is fixed by
     *  correcting the address. */
    placedCountry: text("placed_country"),
    /** For a placed country of "United Kingdom" only: England, Scotland,
     *  Wales or Northern Ireland, from the postcode service (or Nominatim's
     *  state for a town-only address). NULL when the provider could not say;
     *  the rail files that as "No postcode". `UK_NATIONS` in
     *  lib/placed-country.ts is the vocabulary. */
    placedNation: text("placed_nation"),
    /** The region below the country, as the geocoder said: for England the
     *  postcode service's `region` ("London", "South East") or Nominatim's
     *  `state_district`; elsewhere Nominatim's `state` ("Texas"). NULL in
     *  Scotland, Wales and Northern Ireland, where the nation is the region,
     *  and wherever the provider did not say. Derived like the two above;
     *  `regionFromNominatimAddress` / `regionFromPostcodesIo` in
     *  lib/placed-country.ts are the rule. */
    placedRegion: text("placed_region"),
    /** When Harbour last tried to place the home address, whatever came of it
     *  — and, when nothing did, why. `placed_failure` is one of
     *  `PLACED_FAILURES` in lib/placed-country.ts (`postcode_unknown`,
     *  `town_not_found`, `unavailable`); NULL when the address placed, and NULL
     *  with the timestamp when there was nothing to try. Written by the same
     *  geocode that writes the four columns above, so "not on the map" is a
     *  fact with a date and a reason rather than a bare null. The "Addresses
     *  that could not be placed" report and the People rail's "Not placed"
     *  option read these. */
    placedAttemptedAt: timestamp("placed_attempted_at", { withTimezone: true }),
    placedFailure: text("placed_failure"),
    /** Public directory profile extras (shown on the listing): practice/business
     *  name, website, and languages offered. Sourced from WP, member-editable. */
    tradingName: text("trading_name"),
    website: text("website"),
    languages: text("languages"),
    /** Private contact: a public/practice email distinct from the sign-in email.
     *  Held with phone/address, NOT shown in the directory. */
    workEmail: text("work_email"),
    /** The member's own postcode, private: a full one, or the bare district a
     *  WordPress record carries (isStorablePostcode). Nothing publishes more
     *  than the district. lat/lng are where the address placed, for "near me"
     *  search and the directory map. */
    postcode: text("postcode"),
    latitude: real("latitude"),
    longitude: real("longitude"),
    /** Private contact details (the registration record, NOT the public directory). */
    phone: text("phone"),
    /** Street address, in its PARTS: line one here, line two beside it, with the
     *  town, postcode and country in their own columns above. Never one line
     *  carrying the town or postcode as well: nothing can parse, geocode or
     *  publish a value like that. */
    address: text("address"),
    addressLine2: text("address_line2"),
    /** Opt-in to the public member directory (default off — privacy by default). */
    directoryOptIn: boolean("directory_opt_in").notNull().default(false),
    /** Whether the member's OWN postcode is published as a directory location.
     *  The explicit answer to "do you work from home?" — default true so nobody
     *  disappears from the directory at cut-over, with the cut-over email asking
     *  everyone to confirm. Set false once they list practice addresses instead. */
    directoryUseHomeAddress: boolean("directory_use_home_address").notNull().default(true),
    /** Marketing-email consent — honoured by every campaign send. On by default
     *  (established members); one-click unsubscribe sets `unsubscribedAt` + flips
     *  this off. Transactional email (receipts, resets) ignores this flag. */
    marketingOptIn: boolean("marketing_opt_in").notNull().default(true),
    /** WHEN and WHERE that consent was given. The flag alone is not evidence, and
     *  for an address typed into a public form the evidence is the point. Null on
     *  people who predate this (members, the WP import), whose basis is different. */
    marketingOptInAt: timestamp("marketing_opt_in_at", { withTimezone: true }),
    marketingOptInSource: text("marketing_opt_in_source"),
    /** When they themselves last went from not getting the newsletter to
     *  getting it, or confirmed the public form. An unchanged save is neither.
     *  Null unless they have since it was recorded. */
    newsletterOptInAt: timestamp("newsletter_opt_in_at", { withTimezone: true }),
    unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
    /**
     * When somebody opened the emailed link and confirmed this address.
     *
     * The free first year is the flow that asks, because it has neither of the
     * other proofs: the WordPress import (verified by years of post) or a Stripe
     * payment (a card is weak proof, but it is proof). The column is on the
     * MEMBER because an address belongs to the person, and so any later flow
     * that needs it shares this one.
     *
     * Null means "not confirmed through Harbour", which is nearly everybody, and
     * is deliberately NOT read as "unverified" by anything but the free-year
     * application: back-filling imported members with a date nobody observed
     * would be a fact invented to fill a column.
     */
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    /** Stripe customer id, set on first checkout so renewals/subscriptions reuse it. */
    stripeCustomerId: text("stripe_customer_id"),
    /**
     * The membership Checkout Session this person was last given, so a second
     * press of Join or Renew now closes that Stripe page before opening another
     * (`startJoin`). Cleared when a membership activates. On the person, not a
     * membership row: a contact or a rejoiner has none until they have paid.
     */
    membershipCheckoutSessionId: text("membership_checkout_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Soft-delete; non-null means erased. GDPR erasure cascades within the DB. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** The record this one was merged into (services/member-merge.ts). Erasing that person erases this record too. */
    mergedIntoId: uuid("merged_into_id").references((): AnyPgColumn => members.id, { onDelete: "set null" }),

    // ── DIRECTORY: FEES, ACCESS AND AREAS OF EXPERIENCE (design notice §78) ──
    // ACCESS IS PER ADDRESS, and both halves of that live where their address
    // lives: `homeAccessFeatures` below describes the member's OWN address,
    // whose postcode/town/coordinates are on this table; every other address
    // carries its own copy on member_work_locations (schema/work-locations.ts).
    // Two addresses, the same question asked of each — not one answer stored
    // twice.
    //
    // Canonical option lists and every rule about them: lib/directory-fields.ts.
    /** "£70", or a range — "£60–£90". Free text: a range isn't a number, and
     *  not every member charges in sterling. Nothing computes on it. */
    feePerSession: text("fee_per_session"),
    /** "from £45". The concessionary rate itself, where they name one. */
    concessionaryRate: text("concessionary_rate"),
    /** CONCESSION_OPTIONS — sliding scale, low-cost places, trainee rate, free
     *  first conversation. Same jsonb tag-set shape as `settings` above, so one
     *  list drives the form, the stored value and the facet. */
    concessions: jsonb("concessions").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Anything a client should know about fees, in the member's own words. */
    feesNote: text("fees_note"),
    /** AREAS_OF_EXPERIENCE_OPTIONS. 🛑 The member's PRACTICE and the experience
     *  they bring to it — never their identity — and accredited by nobody: the
     *  directory shows it as their own description. */
    areasOfExperience: jsonb("areas_of_experience").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** ALSO_TRAINED_IN_OPTIONS: modalities beyond existential, which every
     *  listed therapist is by default. Optional, a Find a therapist filter. */
    alsoTrainedIn: jsonb("also_trained_in").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** SPECIALIST_TRAINING_OPTIONS: specific methods and trainings (EMDR, IFS).
     *  Optional, a Find a therapist filter. */
    specialistTrainings: jsonb("specialist_trainings").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** ACCESS_OPTIONS for the member's OWN address — the one this table already
     *  describes, published as a directory location when
     *  `directoryUseHomeAddress` is set. A great many therapists see people at
     *  home with no member_work_locations row, so this is the only place they
     *  can say the entrance is step-free.
     *
     *  🛑 NOT A MEMBER-LEVEL COPY OF THE PER-LOCATION ANSWER. It is the answer
     *  for ONE address — this one. The directory facet unions it with the
     *  practice addresses the same way it unions two practice addresses, and
     *  the profile lists it against the address it belongs to. Read it only
     *  when that address is actually published, or a listing advertises the
     *  access of a door nobody was shown. */
    homeAccessFeatures: jsonb("home_access_features").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  },
  (t) => [
    uniqueIndex("members_email_unique").on(t.email),
    // Unique only where a slug is set (nullable column → partial unique index).
    uniqueIndex("members_slug_unique").on(t.slug).where(sql`${t.slug} is not null`),
    index("members_merged_into_idx").on(t.mergedIntoId).where(sql`${t.mergedIntoId} IS NOT NULL`),
    check("members_merged_into_deleted", sql`${t.mergedIntoId} IS NULL OR ${t.deletedAt} IS NOT NULL`),
  ],
);

/**
 * The staff roles a person holds, one row each; their access is the sum of
 * their roles (docs/staff-permissions.md, decision 6). The one place a
 * person's roles are read from (`resolveRoles`, lib/capabilities.ts) and
 * written to (`setStaffRoles`, services/staff-roles.ts).
 */
export const memberRoles = pgTable(
  "member_roles",
  {
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    role: memberRole("role").notNull(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.role] }), index("member_roles_role_idx").on(t.role), check("member_roles_staff_only", sql`${t.role}::text NOT IN ('member', 'exco')`)],
);

/**
 * Data-driven tiers so adding Honorary/Affiliate/Corporate later needs no migration.
 * Seed slugs: uk-member, intl-member, student, life (src/db/seed.ts).
 *
 * See docs/membership-tiers.md for what a fifth tier costs today.
 */
export const membershipTiers = pgTable(
  "membership_tiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    pricePennies: integer("price_pennies").notNull().default(0),
    currency: text("currency").notNull().default("gbp"),
    /** null = no recurring billing (e.g. life/honorary). Otherwise e.g. 'year'. */
    billingInterval: text("billing_interval"),
    /** Stripe Price id for the recurring subscription. 🛑 WRITTEN BY HARBOUR, not
     *  pasted in: `services/stripe-catalogue.ts` creates the Price when a billable
     *  tier is saved and replaces it when the amount changes (Prices are
     *  immutable). Null for a granted tier and while Stripe is dormant. */
    stripePriceId: text("stripe_price_id"),
    /** The Stripe Product the tier owns — what the Price hangs off, what a rename
     *  updates, and what carries `metadata.harbour_tier_slug` back to this row.
     *  Every Price the tier has ever had belongs to this one Product. Null for a
     *  granted tier (Life must never have one) and while Stripe is dormant. */
    stripeProductId: text("stripe_product_id"),
    directoryListingIncluded: boolean("directory_listing_included").notNull().default(true),
    active: boolean("active").notNull().default(true),
    /** Set when the tier is retired: no new joins, no renewals, every row that
     *  points at it kept. Never deleted — `membership_periods.tier_id` is
     *  ON DELETE SET NULL, so a delete would silently blank the tier from the
     *  whole historic record of who was a student and when. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Where the tier sits on the public page, in the pickers and in reports.
     *  Set by hand, because a price-ascending sort puts the free Life tier at
     *  the top of a page about rates. */
    sortOrder: integer("sort_order").notNull().default(0),
    /** Whether the PUBLIC may buy this tier — distinct from `active`, which is
     *  "switched on". The Society may want a concessionary rate the office
     *  grants and nobody can buy. */
    publicJoinable: boolean("public_joinable").notNull().default(true),
    /** The one line that distinguishes this tier on `/membership`. Null = the
     *  page has nothing of its own to say about it, and the card carries a
     *  name, a price and a Join button. */
    blurb: text("blurb"),
    /** Whether `/membership` offers this tier a card. Distinct from
     *  `public_joinable`: a tier can be buyable at a link the office hands out
     *  without being one of the rates the page leads on. A featured tier must
     *  still be joinable to appear, so archiving one takes its card away the
     *  same day. */
    featuredOnMembershipPage: boolean("featured_on_membership_page").notNull().default(false),
    /** Months free to a FIRST-TIME member joining on this tier; null = none, and
     *  a CHECK forbids 0 so null is the only way to say it. 🛑 The tier keeps its
     *  REAL price — pricing it at 0 instead would make everyone on it permanently
     *  exempt from lapsing and auto-archive, via `tierNeverExpires`. */
    introductoryFreeMonths: integer("introductory_free_months"),
    /** Whether members on this tier are asked, at renewal, whether they are
     *  still training — and, if they have finished, which tier they move to.
     *
     *  🛑 A COLUMN BECAUSE IT IS A FACT ABOUT A TIER, not about one slug: a
     *  check on the `student` slug would leave a second training-shaped tier
     *  never asked the question. Off for a new tier: adding a tier and deciding
     *  it is a training rate are two acts. */
    asksStillTraining: boolean("asks_still_training").notNull().default(false),
  },
  (t) => [
    uniqueIndex("membership_tiers_slug_unique").on(t.slug),
    check("membership_tiers_introductory_months", sql`${t.introductoryFreeMonths} IS NULL OR ${t.introductoryFreeMonths} > 0`),
  ],
);

export const membershipStatus = pgEnum("membership_status", ["pending", "active", "lapsed", "cancelled"]);
export const renewalType = pgEnum("renewal_type", ["auto", "manual"]);

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    tierId: uuid("tier_id")
      .notNull()
      .references(() => membershipTiers.id),
    status: membershipStatus("status").notNull().default("pending"),
    /** Whether the subscription auto-renews via Stripe or is renewed manually. */
    renewalType: renewalType("renewal_type").notNull().default("auto"),
    /** null for manual/honorary memberships (no Stripe subscription). */
    stripeSubscriptionId: text("stripe_subscription_id"),
    /** Invoice matching only. An exhausted mandate can no longer collect. */
    failedRenewalSubscriptionId: text("failed_renewal_subscription_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    /** When Stripe created the newest `customer.subscription.updated` or
     *  `.deleted` event applied to this row. An older one, late or
     *  redelivered, is ignored (stripe-settlement.ts). */
    stripeSubscriptionEventAt: timestamp("stripe_subscription_event_at", { withTimezone: true }),
    /** The card Stripe charges (captured on activate/renew) — for the dashboard's
     *  "Visa ·· 4242" line. Null until Stripe is live. */
    cardBrand: text("card_brand"),
    cardLast4: text("card_last4"),
    /**
     * WHEN that card stops working — Stripe's own `exp_month` / `exp_year`, kept
     * as the two numbers it hands over rather than a date, because a card is
     * valid THROUGH THE LAST DAY of its expiry month (migration 20260906T105249).
     *
     * 🛑 THIS IS WHAT LETS HARBOUR SAY IT FIRST. Stripe's "Send emails about
     * expiring cards" is off, as every member email comes from Harbour in the
     * Society's voice, so the notice is `membership-card-expiring`, sent by the
     * daily reminder job about a month out. Null on a row whose card was
     * captured before this existed, and a null expiry is skipped rather than
     * guessed at.
     */
    cardExpMonth: integer("card_exp_month"),
    cardExpYear: integer("card_exp_year"),
    /** Set when a renewal payment starts failing (invoice.payment_failed),
     *  cleared on the next success — drives the "update your card" state + email. */
    paymentFailedAt: timestamp("payment_failed_at", { withTimezone: true }),
    /**
     * Set when an OFF-SESSION renewal stalls because the card's issuer wants the
     * member to authenticate it — 3D Secure (`invoice.payment_action_required`,
     * migration 20260906T011326).
     *
     * 🛑 A DIFFERENT FACT FROM `paymentFailedAt`, AND THE TWO ARE EXCLUSIVE. A
     * failing renewal is a card problem and the ask is "update your card"; this
     * one is a card that works and an issuer waiting for the member, so the ask
     * is "confirm your renewal" and a card update would fix nothing. Every
     * settlement that sets one clears the other, so an account card never has to
     * choose between two asks about a single payment.
     */
    paymentActionRequiredAt: timestamp("payment_action_required_at", { withTimezone: true }),
    /** WHICH invoice is waiting — and therefore the once-only key. Stripe
     *  re-sends the event on every retry that still needs action, so the
     *  conditional UPDATE compares this rather than merely testing for null. */
    paymentActionInvoiceId: text("payment_action_invoice_id"),
    /**
     * The invoice's `hosted_invoice_url` — Stripe's own page, which is where the
     * authentication actually happens.
     *
     * Stored rather than derived: it is opaque and there is no way to build it
     * from an invoice id. Stripe's own words for the field: "The URL for the
     * hosted invoice page, which allows customers to view and pay an invoice. If
     * the invoice has not been finalized yet, this will be null."
     * (https://docs.stripe.com/api/invoices/object). It is the route Harbour can
     * take because it loads no Stripe.js — see the migration.
     */
    paymentActionUrl: text("payment_action_url"),
    /** The student→full check, answered at renewal (migration 0106). On the
     *  MEMBERSHIP, not the member, because it's an answer about a particular year
     *  and must reset with a new one — an answer given three years ago should never
     *  quietly decide today's rate. */
    studentCheckAnsweredAt: timestamp("student_check_answered_at", { withTimezone: true }),
    /** null = unanswered; true = still training; false = finished. */
    studentStillTraining: boolean("student_still_training"),
    // EXPAND-CONTRACT: the table still has `student_next_tier_slug` (text, no
    // foreign key), the same fact as `student_next_tier_id` below. Nothing names
    // it since #969, so it is not declared here. A migration drops it in any
    // release after the one carrying #969, when no version a rollback can land
    // on declares it (docs/backlog.md).
    /** Where they said they should move to when they've finished, as a
     *  reference, so a renamed slug or a retired tier cannot leave it dangling.
     *  RESTRICT rather than a cascade or a null: a tier is archived, never
     *  deleted. */
    studentNextTierId: uuid("student_next_tier_id").references(() => membershipTiers.id, { onDelete: "restrict" }),
    /** A staff move off a student tier, waiting for the renewal date: where
     *  they move, and the period end it waits for (it applies once
     *  `current_period_end` is past it). Both null when nothing is waiting. */
    pendingTierId: uuid("pending_tier_id").references(() => membershipTiers.id, { onDelete: "set null" }),
    pendingTierAfter: timestamp("pending_tier_after", { withTimezone: true }),
    /** The Price the subscription was on when the move was scheduled; a cancel puts it back. */
    pendingTierPriorPriceId: text("pending_tier_prior_price_id"),
    /**
     * When this membership's granted free period ends — null for an ordinary
     * paid membership.
     *
     * 🛑 STAMPED AT JOIN AND NEVER RECOMPUTED (decision 5). The eligibility test
     * is "no row in `membership_periods`", and that stops being true the moment
     * the nightly reconciler opens this member's first period — so a derived
     * answer would say "no free year" about a membership that is not being
     * billed. On the MEMBERSHIP rather than the member for the same reason
     * `student_check_answered_at` is: it is a fact about one joining, and
     * somebody who takes a free year, lapses and rejoins in 2031 must not read
     * as introductory for ever.
     *
     * While it is in force there is NO Stripe object at all: `renewal_type` is
     * `manual`, `stripe_subscription_id` is null, and `current_period_end` is
     * this same date, so lapsing and the reminders need no special case.
     */
    introductoryUntil: timestamp("introductory_until", { withTimezone: true }),
    /**
     * When somebody APPLIED for a free first year on this membership.
     *
     * 🛑 A FREE YEAR IS APPLIED FOR, NOT TAKEN. The join writes a `pending` row
     * carrying this and the two fields below; a link confirms the address
     * (`members.email_verified_at`); the membership secretary approves; only
     * then does `introductory_until` above get stamped and the status become
     * `active`. Before that the person is not a member and every gate says so,
     * because `liveMembership` does not count `pending`.
     *
     * It is a column of its own rather than "a pending row with a manual renewal
     * type" because an office-made pending membership and an abandoned Stripe
     * checkout are both pending rows too, and neither belongs in the secretary's
     * queue.
     */
    introductoryAppliedAt: timestamp("introductory_applied_at", { withTimezone: true }),
    /**
     * The three things an applicant is asked, and the whole of what the
     * secretary is judging: the course, where it is, and who could confirm it,
     * so it looks to the applicant as if the Society could follow up.
     *
     * All three are the applicant's own words and deliberately NOT
     * `member_affiliations` rows: that table is the office's curated vocabulary
     * and a link into it is a claim the Society has ACCEPTED, which is exactly what
     * this is not yet.
     *
     * 🛑 `introductory_course` IS THE COURSE ALONE. Rows written before migration
     * 20260905T140022 hold "what you are studying, and where" in this one field,
     * which reads correctly under a Course label and wrongly nowhere.
     */
    introductoryCourse: text("introductory_course"),
    introductoryInstitution: text("introductory_institution"),
    /**
     * The free period this application was made UNDER, in months.
     *
     * 🛑 THE OFFER MOVES AND THE APPLICATION DOES NOT. The tier's own
     * `introductory_free_months` is a tick-box the office sets, so reading the
     * tier alone would quote a member awaiting approval a price she applied not
     * to pay, under a banner saying she applied for a free first year.
     *
     * Stamped by `startJoin`, read by the account card. It is deliberately NOT
     * what approval grants: `approveFreeYear` re-reads the tier and refuses when
     * the offer has been withdrawn, because the tier says what is GIVEN and this
     * says what was ASKED FOR.
     */
    introductoryFreeMonths: integer("introductory_free_months"),
    /** The institution registry's address. Harbour never emails it; the review
     *  screen offers it as a mailto for a person to decide about. */
    introductoryRegistryEmail: text("introductory_registry_email"),
    introductoryApprovedAt: timestamp("introductory_approved_at", { withTimezone: true }),
    /**
     * Declined, and why — the office's own words, emailed to the applicant
     * verbatim.
     *
     * 🛑 THE ROW SURVIVES A DECLINE; `expireStalePendingJoins`'s delete does not
     * apply here. An abandoned checkout is nobody's decision; a decline is one
     * the office took and may be rung up about, so its record stays.
     *
     * The membership stays `pending`, which is what one that never started is.
     */
    introductoryDeclinedAt: timestamp("introductory_declined_at", { withTimezone: true }),
    introductoryDeclinedReason: text("introductory_declined_reason"),
    /** Set null rather than cascaded: a staff member leaving must not delete the
     *  record of an approval they made. */
    introductoryApprovedBy: uuid("introductory_approved_by").references(() => members.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Enforce "at most one active membership per member" at the DB level.
    uniqueIndex("memberships_one_active_per_member")
      .on(t.memberId)
      .where(sql`${t.status} = 'active'`),
    // The partial-unique above only covers active rows; lapsed/pending/cancelled
    // lookups by member (getMemberForAdmin, billing) need a plain index too.
    index("memberships_member_idx").on(t.memberId),
    /** The reminder job's read: which free-year memberships are closing.
     *  Partial, because all but a handful of rows will never carry one. */
    index("memberships_introductory_idx").on(t.introductoryUntil).where(sql`${t.introductoryUntil} IS NOT NULL`),
    /** Who is waiting to confirm a renewal. Partial for the same reason: null on
     *  all but a handful of rows, and the reminder job asks the question of
     *  every row it considers. */
    index("memberships_payment_action_idx").on(t.paymentActionRequiredAt).where(sql`${t.paymentActionRequiredAt} IS NOT NULL`),
    /** The membership secretary's queue: free-year applications not yet
     *  approved, oldest first. Partial for the same reason as the one above. */
    index("memberships_awaiting_approval_idx")
      .on(t.introductoryAppliedAt)
      .where(sql`${t.introductoryAppliedAt} IS NOT NULL AND ${t.introductoryApprovedAt} IS NULL AND ${t.introductoryDeclinedAt} IS NULL`),
    /** The same CHECK the tier column carries: null is the only way to say
     *  "none", so a zero cannot come to mean it too. */
    check("memberships_introductory_months", sql`${t.introductoryFreeMonths} IS NULL OR ${t.introductoryFreeMonths} > 0`),
  ],
);

/**
 * A logged request to be erased — the compliance backbone (design Rev B §30, §41).
 *
 * The interface cannot discharge every request (erasing is one record at a time,
 * and requests routinely cover more), so it records them instead of pretending.
 * Migration 0118 carries the reasoning; the two decisions worth knowing here are
 * that the clock runs from `receivedAt` rather than the logging date, and that
 * the row survives the person on purpose.
 */
export const erasureRequests = pgTable(
  "erasure_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Set null when the person is erased — the row is the evidence the request
     *  was actioned, so it must outlive them. */
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    /** Their name as it was at logging, so the row still reads afterwards. */
    personLabel: text("person_label").notNull(),
    /** When the request ARRIVED. The statutory clock runs from here, not from
     *  when somebody got round to logging it. */
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    /** Stored rather than derived: this row must keep showing the date that was
     *  promised, even if the period is later reconfigured. */
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    /** email | letter | telephone | in_person | third_party — a fixed list, so
     *  it is reportable. */
    arrivedVia: text("arrived_via").notNull(),
    /** "What the request covers, in their words." */
    covers: text("covers"),
    loggedBy: uuid("logged_by").references(() => members.id, { onDelete: "set null" }),
    loggedByLabel: text("logged_by_label").notNull(),
    /** Null while open. A logged request is not a discharged one. */
    dischargedAt: timestamp("discharged_at", { withTimezone: true }),
    dischargedNote: text("discharged_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erasure_requests_open_idx").on(t.memberId), index("erasure_requests_due_idx").on(t.dueAt)],
);

/**
 * A tombstone for somebody who has been erased — the thing that makes an
 * erasure survive the cut-over re-import. Migration 0121 carries the full
 * reasoning; the short version is that `eraseMember()` is a hard delete, and
 * the WP importer matches on `source_ref` then email then INSERTS, so without
 * this the re-import would re-create erased people whole from a WordPress
 * snapshot that never heard about the request.
 *
 * 🛑 NO PLAINTEXT ADDRESS AND NO NAME. It holds a fingerprint of the address
 * and the WP row id, which is everything the importer matches on and nothing
 * that reads back as a person. A "forget me" list holding everybody's email
 * would be the very thing it exists to prevent.
 */
export const erasedPeople = pgTable(
  "erased_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Hex SHA-256 of `trim(lower(email))` — see `emailFingerprint()` in
     *  services/member-erase.ts, the one definition both sides use. */
    emailSha256: text("email_sha256").notNull(),
    /** `wp:user:<id>` when the erased row had one. Not a fact about the person;
     *  it catches an address that changed in WP after the first import. */
    sourceRef: text("source_ref"),
    erasedAt: timestamp("erased_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("erased_people_email_idx").on(t.emailSha256), index("erased_people_source_ref_idx").on(t.sourceRef)],
);

/**
 * The monthly reachability check on a listed member's website address(es) —
 * one row per (member, url). See migration `website_link_checks` for why this
 * is a table rather than a pair of columns on `members`, and
 * `src/lib/website-check.ts` for the classification rule.
 */
export const memberWebsiteChecks = pgTable(
  "member_website_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** The normalised absolute URL, one line of `members.website`. */
    url: text("url").notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
    /** 'ok' | 'broken' | 'blocked' — `WebsiteOutcome` in lib/website-check.ts. */
    outcome: text("outcome").notNull(),
    /** The HTTP status where there was one; null for DNS failures and timeouts. */
    statusCode: integer("status_code"),
    /** Consecutive 'broken' runs. Any other outcome resets it to 0. */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /** When the member was last emailed about THIS address (cleared on recovery). */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("member_website_checks_member_url_key").on(t.memberId, t.url),
    index("member_website_checks_member_idx").on(t.memberId),
    index("member_website_checks_stale_idx").on(t.lastCheckedAt),
  ],
);

/** Signed-out retries are proposals until payment. Only the opaque attempt
 * id goes to Stripe. Activation or expiry removes the proposed names. */
export const pendingJoinNames = pgTable(
  "pending_join_names",
  {
    attemptId: uuid("attempt_id").primaryKey(),
    membershipId: uuid("membership_id").notNull().references(() => memberships.id, { onDelete: "cascade" }),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pending_join_names_membership_idx").on(t.membershipId)],
);

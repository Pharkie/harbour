import { IN_PERSON, ONLINE } from "./member-options.js";
// The three directory dimensions of design notice §78 — fees and concessions,
// access to the practice, and areas of experience — as pure data and pure
// rules.
//
// 🛑 CLIENT-SAFE. No DB, no env, no service imports: this module is loaded by
// the SSR public site (the profile form, the listing, the facet rail), by the
// directory service, AND by the admin React bundle, which cannot import
// src/services/**. Never hand-copy a list below into a second place; see
// docs/facets.md.
//
// WHY THESE THREE TOGETHER. §78's rule is that they are filters or they are
// decoration: a fee somebody cannot search on does not help them find a
// therapist they can afford. So every list here is both the form's tick-boxes
// and the rail's facet options, and the stored value IS the facet value.

/**
 * What a member on a tier that carries no Find a therapist listing is told, and
 * what the office is told about the same member. One bare fact each, in the two
 * voices, and no advice under either.
 *
 * Without the member's sentence the consequence of a tier with
 * `directory_listing_included` off is INVISIBLE: their listing switch and the
 * welcome wizard's listing pages are simply absent. So it may be the one line on
 * a page that otherwise says nothing (docs/copy-style.md: a fact the reader
 * cannot see and would be harmed by getting wrong).
 *
 * Two strings because they answer two questions. The member asks "why can't I
 * be listed?", and "qualified" is the Society's own word for it. The office is
 * looking at somebody else's record and asking "why is there no button?", where
 * the useful fact is which lever moves it — the tier's own setting, on People →
 * Membership tiers.
 */
export const DIRECTORY_TIER_EXCLUDED_MEMBER = "Find a therapist is for qualified members.";
export const DIRECTORY_TIER_EXCLUDED_ADMIN = "This tier isn’t included in Find a therapist.";

/**
 * The four concessions a member can tick.
 *
 * The STORED value is the short label, because it is the one the rail and the
 * listing card show and a facet whose value differs from its label is a bug
 * waiting to happen. The form asks in fuller words — "A number of low-cost
 * places" is a clearer question than "Low-cost places" is — so the longer
 * wording lives in CONCESSION_QUESTION beside it rather than in the data.
 */
export const CONCESSION_OPTIONS: string[] = ["Sliding scale", "Low-cost places", "Trainee rate", "Free first conversation"];

/** How the profile form asks for each concession. Keyed by the stored value. */
export const CONCESSION_QUESTION: Record<string, string> = {
  "Sliding scale": "Sliding scale",
  "Low-cost places": "A number of low-cost places",
  "Trainee rate": "Reduced rate for trainees",
  "Free first conversation": "Free first conversation",
};

/**
 * The roll-up option at the head of the Fees facet: does this member offer
 * anything below their standard fee at all?
 *
 * It is a real answer to a real question — a client who cannot pay £80 wants
 * every listing that might flex, not to guess which of four ticks to try — and
 * it is derived rather than stored, so it can never disagree with the ticks.
 */
export const OFFERS_CONCESSIONS = "Offers concessions";

/**
 * Access features, asked PER PRACTICE LOCATION.
 *
 * Per location because that is where they are true: a therapist with a
 * step-free consulting room in Clapham and a first-floor one in Soho has two
 * different answers, and one flag on the person would be wrong about one of
 * them — in the direction that sends somebody on a journey they cannot
 * complete.
 *
 * A wrong tick sends a visitor to a room they cannot get into, so each label
 * must name a THING the building has and be unambiguous on its own. The form
 * carries no note under these boxes; fix a label rather than add one.
 *
 * 🛑 THE STRING IS THE STORED VALUE. Renaming an option needs a migration that
 * rewrites the rows holding the old one, or those rows fail `pickKnown` and the
 * ticks silently turn themselves off.
 */
export const ACCESS_OPTIONS: string[] = [
  "Step-free entrance",
  "Lift to the room",
  "Accessible WC",
  "Hearing loop",
  "Ground-floor room",
  "Parking on site",
  "Waiting room available",
  "Assistance dogs welcome",
];

/**
 * The tag a listing carries for a member who does not see anybody in person.
 *
 * NOT AN ACCESSIBILITY FAILURE: for a great many members it is the whole
 * answer, and it tells somebody looking for a room that this is not one. A
 * member is online-only when they offer Online and not In person, derived from
 * `settings` and never stored twice. It is not a rail option: the rail's
 * Setting group asks the question, and Access is the in-person half of it
 * (`accessInEffect`).
 */
export const ONLINE_ONLY = "Online only";

/**
 * The Access ticks that count, given the Setting ticks beside them.
 *
 * 🛑 ACCESS IS A DEPENDENT GROUP, UNDER "IN PERSON" (docs/facets.md, rule 8).
 * Every option describes a building, so Access means nothing without In person.
 * A request carrying Access ticks and no In person tick has them dropped, and
 * the rail draws them unticked: a box still ticked under a hidden group after In
 * person was cleared, or a browser that cannot hide the group at all. The page
 * and the directory service both ask this, so "Clear N" counts what filters.
 *
 * 🛑 ONLY ACCESS_OPTIONS COUNT. The ticks come from the URL, and an old link
 * carries values the rail no longer offers ("Online only"). Kept, such a value
 * matches nobody and silently empties the in-person results.
 */
export const accessInEffect = (setting: readonly string[], access: readonly string[]): string[] =>
  setting.includes(IN_PERSON) ? pickKnown(ACCESS_OPTIONS, access) : [];

/** Every option the Fees facet offers, in rail order. */
export const FEES_FACET_OPTIONS: string[] = [OFFERS_CONCESSIONS, ...CONCESSION_OPTIONS];

/**
 * Areas of experience.
 *
 * 🛑 TWO RULES, BOTH LOAD-BEARING (§78), and both are about what this list is
 * NOT. It describes the therapist's PRACTICE and the experience they bring to
 * it, never their identity — a member ticking "Refugee and asylum experience"
 * is saying they have worked with it, not that it is their own history. And the
 * Society does not accredit any of it: the directory shows it as the member's
 * own description — AREAS_NOTE_PUBLIC below says so to visitors, and it must
 * not be shortened further into a badge. The member's form carries no note
 * under the heading.
 */
export const AREAS_OF_EXPERIENCE_OPTIONS: string[] = [
  "Race, culture and ethnicity",
  "LGBTQ+ clients",
  "Gender identity and transition",
  "Neurodivergence",
  "Disability and long-term illness",
  "Faith and belief",
  "Refugee and asylum experience",
  "Class and money",
];

/**
 * Trainings beside existential.
 *
 * 🛑 EVERY LISTED THERAPIST IS AN EXISTENTIAL THERAPIST, so neither list offers
 * "Existential" and neither may read as a replacement for it: "Also trained in"
 * is the other modalities a therapist holds as well, "Specialist trainings" the
 * specific methods. Both optional, both a both-group on Find a therapist
 * (docs/find-a-therapist-spec.md, 4.6), both the Society's own lists to edit.
 *
 * 🛑 THE STRING IS THE STORED VALUE, as for every list here: renaming an option
 * needs a migration that rewrites the rows holding the old one. Adding or
 * removing one does not. Initialisms are spelt out with the short form after
 *, so a search for
 * "EMDR" or "IFS" finds the option by its last word.
 */
export const ALSO_TRAINED_IN_OPTIONS: string[] = [
  "Arts therapies (art, drama, music)",
  "Body psychotherapy",
  "Cognitive behavioural therapy (CBT)",
  "Gestalt",
  "Group analysis",
  "Humanistic",
  "Integrative",
  "Jungian",
  "Person-centred",
  "Psychoanalytic",
  "Psychodrama",
  "Psychodynamic",
  "Psychosynthesis",
  "Systemic and family therapy",
  "Transactional analysis",
  "Transpersonal",
];

export const SPECIALIST_TRAINING_OPTIONS: string[] = [
  "Acceptance and commitment therapy (ACT)",
  "Cognitive analytic therapy (CAT)",
  "Compassion-focused therapy (CFT)",
  "Dialectical behaviour therapy (DBT)",
  "Emotionally focused therapy (EFT)",
  "Eye movement desensitisation and reprocessing (EMDR)",
  "Hypnotherapy",
  "Internal Family Systems (IFS)",
  "Mentalisation-based therapy (MBT)",
  "Mindfulness-based therapy",
  "Psychedelic integration",
  "Psychosexual and relationship therapy",
  "Schema therapy",
  "Sensorimotor psychotherapy",
  "Solution-focused brief therapy",
  "Somatic Experiencing",
];

/** The same two facts, said to a visitor rather than to the member. */
export const AREAS_NOTE_PUBLIC = "Their own description of their practice. We do not accredit these areas.";

/**
 * What each listing field is CALLED where a member fills it in: the welcome
 * wizard and the account profile. One set of words, so a member who fills in
 * the wizard and later edits their profile knows they are the same fields.
 * Here because `src/lib/` is where shared vocabulary lives (docs/conventions.md).
 *
 * 🛑 SAID TO THE MEMBER, so never to a visitor. Find a therapist and the public
 * profile speak about the therapist ("Works with"), where "Who you work with"
 * would read as a question about the visitor.
 */
export const LISTING_FIELD_LABELS = {
  about: "About you",
  registeredWith: "Registered with",
  memberOf: "Member of",
  services: "What you offer",
  languages: "Languages",
  areas: "Areas of experience",
  alsoTrainedIn: "Also trained in",
  specialistTrainings: "Specialist trainings",
  /** The member's wording, as for every entry here. */
  clientTypes: "Who you work with",
} as const;

/**
 * The same fields as the office names them on a member's record and in the
 * staff listing editor: the same words, spoken about the member rather than to
 * them.
 */
export const STAFF_LISTING_FIELD_LABELS = {
  ...LISTING_FIELD_LABELS,
  about: "About them",
  services: "What they offer",
  clientTypes: "Who they work with",
} as const;

/**
 * Says the listing fields above were RENDERED — the house marker idiom, and
 * here for the reason it exists everywhere else on this form: an absent field
 * is a question that was never put, not an answer of "none".
 *
 * 🛑 REQUIRED BECAUSE THE ADDRESSES OUTLIVE THE LISTING. A member who has opted
 * out of Find a therapist gets the practice-address list without the listing
 * fields, so their "Save this address" posts a form that carries no
 * accreditation, no trading name, no websites and no tick-boxes. Without this
 * marker `/api/account/profile` reads those absences as empty values and
 * silently wipes the lot.
 */
export const LISTING_FIELDS_SUBMITTED_FIELD = "listingFieldsSubmitted";

/**
 * The Society's non-endorsement disclaimer (docs/content-parity.md, gap 3).
 *
 * 🛑 THE WORDPRESS DIRECTORY'S WORDS (community `members-directory`, wp post
 * 23063), in the first person the Society writes in everywhere and otherwise
 * unchanged. This is liability-bearing copy: paraphrasing narrows what it
 * disclaims, so "we" stands for "the Society" and nothing else moves, and its one
 * grammatical slip ("the therapist competence") is not worth re-opening a
 * sentence the Society has stood behind. The first half says a listing is not a recommendation; the
 * second says whose job it is to check, and names the moment — before
 * contracting, not after.
 *
 * Rendered on the index AND on every listing: somebody who arrived at one
 * therapist from a search engine has never seen the index, and the listing is
 * where they decide to make contact.
 */
export const DIRECTORY_DISCLAIMER =
  "We take no responsibility and do not specifically endorse anyone in the directory. " +
  "Should you be looking for a therapist, please ensure that the therapist competence matches your requirements before contracting your sessions.";

/** Keep only values that are in a canonical list — what a form POST is trusted for. */
export const pickKnown = (allowed: string[], values: readonly string[]): string[] => allowed.filter((o) => values.includes(o));

/**
 * Is a member online-only? Offers Online, does not offer In person.
 *
 * A member with neither is NOT online-only: an empty Setting says nothing, and
 * answering it for them would tag a listing "Online only" on the strength of a
 * field they never filled in.
 */
export const isOnlineOnly = (settings: readonly string[]): boolean => settings.includes(ONLINE) && !settings.includes(IN_PERSON);

/**
 * Does this member offer anything below their standard fee?
 *
 * A concessionary rate on its own counts: a member who wrote "from £45" and
 * ticked nothing is offering a concession, and dropping them from the roll-up
 * would hide the very listings it exists to surface.
 */
export const offersConcessions = (m: { concessions: readonly string[]; concessionaryRate?: string | null }): boolean =>
  m.concessions.length > 0 || Boolean(m.concessionaryRate?.trim());

/**
 * The money line on a listing card: the fee, and nothing else.
 *
 * 🛑 NO CONCESSION PILL. A concession is something a client FILTERS for, not
 * something a listing advertises: all four are in the rail's "Fees and
 * concessions" group (plus the derived "Offers concessions"), and the member's
 * own page states them in full. The card is the one surface that must not sell
 * them.
 *
 * 🛑 A LISTING WITH NO FEE SAYS NOTHING HERE — it does not fill the slot with
 * "Fee on enquiry" or an empty row. That is §46's empty-summary rule applied
 * outward: a summary of nothing is worse than no summary, because it reads as
 * an answer.
 */
export function cardFee(m: { fee?: string | null }): string | null {
  return (m.fee ?? "").trim() || null;
}

/**
 * Every access feature a member offers ANYWHERE, for the member-level facet.
 *
 * The union, not the intersection: the facet answers "could this person see me
 * somewhere step-free", and the listing then says at which address. The
 * intersection would hide a therapist whose second room is exactly the one the
 * client needs.
 */
export const accessAcrossLocations = (locations: readonly { access: readonly string[] }[]): string[] =>
  ACCESS_OPTIONS.filter((o) => locations.some((l) => l.access.includes(o)));

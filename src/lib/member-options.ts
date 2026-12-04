// Canonical member option-lists: the directory facets, the member self-service
// profile form, and the admin all pick from these, so the stored values always
// match what the facets/forms offer. Pure data (no DB/env) — importable from both
// the SSR services and the admin React bundle, like lib/capabilities + lib/facets.
import { moduleOn } from "./modules.js";
import { ORG_SHORT_NAME } from "./org.js";

/**
 * The "Anything we should know" example, on the wizard's details step and on
 * /account/details, the two forms that ask it.
 *
 * 🛑 It carries "e.g." because without it a placeholder reads as a saved
 * answer, and the pronouns and postcode fields beside it say "e.g." too. The
 * examples name things the Society does, so a member can tell at a glance
 * whether the field is for them.
 *
 * Shared rather than typed twice: two prompts for one field is how somebody
 * concludes they are two fields.
 */
export const ACCESS_NEEDS_PLACEHOLDER = "e.g. Email rather than telephone, or step-free access at events";

// "You work with" is three distinct axes, each its own directory facet + form
// group:
//  - SETTING: how sessions happen (in person / online);
//  - CLIENT_TYPE: who the work is with, inclusive, non-mononormative;
//  - WORK_TYPE: what's offered (therapy, supervision, training, …).
/**
 * The two ways a member can work. Named individually as well as listed, because
 * several places ask about ONE of them: whether to show the per-address access
 * questions, whether a listing is "Online only".
 */
export const IN_PERSON = "In person";
export const ONLINE = "Online";
export const SETTING_OPTIONS: string[] = [IN_PERSON, ONLINE];

/**
 * WHERE SOMEBODY SEES CLIENTS: one question, three answers, exactly one of them
 * chosen at all times.
 *
 * 🛑 Not two free checkboxes (both can be unticked, and a therapist who sees
 * nobody is invisible to every filter on Find a therapist); not a "Both" radio
 * (it names a combination, not an answer); not a locked last checkbox, nor any
 * control with an instruction under it. `In person and online` answers "where
 * do you see clients?" as "Both" does not, and exactly one is always selected,
 * so the invalid state has no markup to live in.
 *
 * 🛑 The storage is an array: `members.settings` holds `SETTING_OPTIONS`
 * strings, because it is a directory FACET and the public filters, the listing
 * page and the WordPress import read it as a list. The radio is a VIEW of that
 * array, mapped both ways here so all three mounts share one mapping.
 */
export type PracticeMode = { value: string; label: string; settings: string[] };

export const PRACTICE_MODES: PracticeMode[] = [
  { value: "in-person", label: "In person only", settings: [IN_PERSON] },
  { value: "online", label: "Online only", settings: [ONLINE] },
  // 🛑 Last, and the default: an empty `settings` reads as both, and nearly
  // every member arrives holding it. Last because the two single answers are
  // the ones a reader scans for.
  { value: "both", label: "In person and online", settings: [IN_PERSON, ONLINE] },
];

/**
 * The one field the group posts under, and the marker saying the question was PUT.
 *
 * 🛑 The marker is not redundant: a drawn radio group always posts, but silence
 * still means "this form did not draw the control". `/api/welcome/listing-where`
 * shares this page's save path and does not ask the question; without the
 * marker its silence would wipe the answer. The name stays `settingsSubmitted`
 * because `onboarding-where-no-silent-loss.integration.test.ts` asserts that
 * route never sends it.
 */
export const PRACTICE_MODE_FIELD = "practiceMode";
export const PRACTICE_SETTINGS_SUBMITTED_FIELD = "settingsSubmitted";

/**
 * The ticks a stored `settings` array means, in canonical order.
 *
 * 🛑 AN EMPTY ARRAY READS AS BOTH, NOT AS "NEITHER", and it is the ordinary
 * case: most members have never been asked, so blank as "sees nobody" would
 * pre-select the one answer that is never true. The decision lives in the
 * vocabulary so all three mounts inherit it.
 */
export function practiceSettingsFrom(settings: readonly string[] | null | undefined): string[] {
  const chosen = SETTING_OPTIONS.filter((o) => settings?.includes(o));
  return chosen.length > 0 ? chosen : [...SETTING_OPTIONS];
}

/**
 * Which of the three answers a stored `settings` array IS — the value the radio
 * arrives holding.
 *
 * 🛑 IT ALWAYS ANSWERS ONE OF THE THREE, because `practiceSettingsFrom` has
 * already read blank as both. There is no "unanswered" value to select, which is
 * what makes the invalid state unrepresentable rather than merely refused: a
 * member who has never been asked meets a group with `In person and online`
 * chosen, which is what their listing already claims.
 */
export function practiceModeFrom(settings: readonly string[] | null | undefined): string {
  const chosen = practiceSettingsFrom(settings);
  const match = PRACTICE_MODES.find((m) => m.settings.length === chosen.length && m.settings.every((s) => chosen.includes(s)));
  // The fall-back is the same answer an empty array gives, and it is unreachable
  // while PRACTICE_MODES covers every combination SETTING_OPTIONS can produce —
  // asserted in tests/unit/practice-mode.test.ts rather than assumed here.
  return match?.value ?? "both";
}

/**
 * The same answer as `practiceModeFrom`, as the words the member chose.
 *
 * 🛑 Never `settings.join(" and ")`: that prints the storage, and an EMPTY
 * array would read "Not set" where the editor shows "In person and online"
 * (blank means both, `practiceSettingsFrom`). One derivation, so the record and
 * the editor cannot describe one column two ways.
 */
export function practiceModeLabel(settings: readonly string[] | null | undefined): string {
  const value = practiceModeFrom(settings);
  return PRACTICE_MODES.find((m) => m.value === value)?.label ?? value;
}

/**
 * What a POST of this group means: the stored array for the chosen answer, or
 * null when the value is not one we offer.
 *
 * 🛑 Null is reachable only by a hand-made POST (a drawn radio group always
 * posts one of its three values), and callers still guard it: leave the column
 * alone, report it after the save, and never bin the rest of the form over it.
 */
export function practiceSettingsFromMode(value: string | null | undefined): string[] | null {
  return PRACTICE_MODES.find((m) => m.value === value)?.settings.slice() ?? null;
}

/** Does this member see anybody face to face? What decides whether they are
 *  asked where, and whether access is asked per address. */
export function seesInPerson(settings: readonly string[] | null | undefined): boolean {
  return practiceSettingsFrom(settings).includes(IN_PERSON);
}
export const CLIENT_TYPE_OPTIONS: string[] = ["Individuals", "Couples & relationships", "Families", "Groups"];
export const WORK_TYPE_OPTIONS: string[] = [
  "Psychotherapy & counselling",
  "Supervision",
  "Training & CPD",
  "Coaching",
  "Expert witness",
  "Mediation",
];

// ── Registered with, and Member of ──────────────────────────────────────────
//
// Two lists on a Find a therapist listing: the registers a
// therapist is on, each with an optional number and a link to that body's
// public register, and the professional bodies and networks they belong to.
// Both are filters on Find a therapist (docs/find-a-therapist-spec.md, 4.2).
//
// 🛑 A TYPED NAME ("Another register or licence", "Other") IS NEVER A FILTER
// OPTION. Typed names split one body into several one-person ticks; it is shown
// on the profile and found by the search box. When three members name the same
// body, it joins the list here.
//
// The Registration Officer decides additions; the keys are stored in
// members.registered_with / members.member_of and ride in Find a therapist's
// address bar, so a key never changes once used.

export type ListedBody = {
  /** Stored and in the address bar. Never changes. */
  key: string;
  /** Its official full name. */
  full: string;
  /** Its initials, what the results row calls it; the full name again when
   *  it has none. */
  short: string;
  /** What the forms, the rail and the profile call it: `bodyName`, never
   *  typed, so it can't drift from the two above. */
  label: string;
};
export type RegisterBody = ListedBody & {
  /** Its public register: straight to the entry where the register can be
   *  searched by number (BACP), its search page otherwise. */
  register: (num: string) => string;
};

/**
 * A body's name wherever it is a label or named: "UK Council for
 * Psychotherapy (UKCP)". 🛑 NEVER AN INITIALISM ALONE: nobody is
 * assumed to know one, UKCP and BACP included. The results row's compact
 * line is the one place the initials stand alone (`registersShort`).
 */
export const bodyName = (b: { full: string; short: string }): string => (b.short && b.short !== b.full ? `${b.full} (${b.short})` : b.full);
const named = <T extends { full: string; short: string }>(b: T): T & { label: string } => ({ ...b, label: bodyName(b) });

/** The "Another register or licence" row's key: it takes a typed name. */
export const ANOTHER_REGISTER = "another";
export const ANOTHER_REGISTER_LABEL = "Another register or licence";
/** The "Other" row of Member of: it takes a typed name. */
export const OTHER_MEMBERSHIP = "other";
export const OTHER_MEMBERSHIP_LABEL = "Other";

const page = (url: string) => () => url;

/** The registers, NHS England's five first (BACP, UKCP, ACC, NCPS, BPC; its
 *  guidance of 28 Aug 2026), then the others the Professional Standards
 *  Authority accredits, then three outside it. Official full names, as the
 *  proposal (6 Nov) checked them at source. */
export const REGISTERS: readonly RegisterBody[] = [
  { key: "UKCP", full: "UK Council for Psychotherapy", short: "UKCP", register: page("https://www.psychotherapy.org.uk/find-a-therapist/") },
  {
    key: "BACP",
    full: "British Association for Counselling and Psychotherapy",
    short: "BACP",
    register: (num: string) => `https://www.bacp.co.uk/search/Register${num.trim() ? `?q=${encodeURIComponent(num.trim())}` : ""}`,
  },
  { key: "BPC", full: "British Psychoanalytic Council", short: "BPC", register: page("https://www.bpc.org.uk/find-a-therapist") },
  { key: "NCPS", full: "National Counselling & Psychotherapy Society", short: "NCPS", register: page("https://ncps.com") },
  { key: "ACC", full: "Association of Christians in Counselling and Linked Professions", short: "ACC", register: page("https://www.acc-uk.org") },
  { key: "HCPC", full: "Health and Care Professions Council", short: "HCPC", register: page("https://www.hcpc-uk.org/check") },
  { key: "UKAHPP", full: "UK Association for Humanistic Psychology Practitioners", short: "UKAHPP", register: page("https://ahpp.org.uk/ukahpp-register/") },
  { key: "COSCA", full: "Counselling & Psychotherapy in Scotland", short: "COSCA", register: page("https://cosca.org.uk") },
  // The CBT Register, named as its body.
  { key: "BABCP", full: "British Association for Behavioural and Cognitive Psychotherapies", short: "BABCP", register: page("https://portal.babcp.com/therapist/register") },
  { key: "COSRT", full: "College of Sexual and Relationship Therapists", short: "COSRT", register: page("https://www.cosrt.org.uk") },
  { key: "ECP", full: "European Certificate of Psychotherapy", short: "ECP", register: page("https://www.europsyche.org/ecp") },
  { key: "IACP", full: "Irish Association for Counselling and Psychotherapy", short: "IACP", register: page("https://iacp.ie") },
  { key: "ICP", full: "Irish Council for Psychotherapy", short: "ICP", register: page("https://psychotherapycouncil.ie/find/") },
].map(named);

export const MEMBERSHIP_BODIES: readonly ListedBody[] = [
  { key: "BPS", full: "British Psychological Society", short: "BPS" },
  { key: "BPS-TPS", full: "Transpersonal Psychology Section of the British Psychological Society", short: "BPS" },
  { key: "PINK", full: "Pink Therapy", short: "Pink Therapy" },
  { key: "BAATN", full: "Black, African and Asian Therapy Network", short: "BAATN" },
  { key: "FETE", full: "Federation for Existential Therapy in Europe", short: "FETE" },
  { key: "PHPN", full: "Psychedelic Health Professionals Network", short: "Psychedelic Health Professionals Network" },
].map(named);

/** One row of members.registered_with. UKCP's number is not here: it is
 *  members.ukcp_number, which the UKCP register reads too. */
export type RegisteredEntry = { body: string; number?: string; name?: string };
/** One row of members.member_of. */
export type MembershipEntry = { body: string; name?: string };

export const REGISTER_NUMBER_MAX = 40;
export const BODY_NAME_MAX = 120;

const registerKeys = new Set([...REGISTERS.map((r) => r.key), ANOTHER_REGISTER]);
const membershipKeys = new Set([...MEMBERSHIP_BODIES.map((r) => r.key), OTHER_MEMBERSHIP]);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A stored or posted Registered with, kept to the list: known bodies only,
 *  each once, in the list's order, numbers and the typed name trimmed. */
export function cleanRegisteredWith(v: unknown): RegisteredEntry[] {
  if (!Array.isArray(v)) return [];
  const byKey = new Map<string, RegisteredEntry>();
  for (const raw of v) {
    const body = typeof raw === "string" ? raw : (raw as { body?: unknown })?.body;
    if (typeof body !== "string" || !registerKeys.has(body) || byKey.has(body)) continue;
    const r = typeof raw === "object" && raw ? (raw as { number?: unknown; name?: unknown }) : {};
    const entry: RegisteredEntry = { body };
    const num = text(r.number, REGISTER_NUMBER_MAX);
    if (num) entry.number = num;
    if (body === ANOTHER_REGISTER) entry.name = text(r.name, BODY_NAME_MAX);
    byKey.set(body, entry);
  }
  return [...REGISTERS.map((r) => r.key), ANOTHER_REGISTER].flatMap((k) => (byKey.has(k) ? [byKey.get(k)!] : []));
}

/** A stored or posted Member of, kept to the list, as `cleanRegisteredWith`. */
export function cleanMemberOf(v: unknown): MembershipEntry[] {
  if (!Array.isArray(v)) return [];
  const byKey = new Map<string, MembershipEntry>();
  for (const raw of v) {
    const body = typeof raw === "string" ? raw : (raw as { body?: unknown })?.body;
    if (typeof body !== "string" || !membershipKeys.has(body) || byKey.has(body)) continue;
    const entry: MembershipEntry = { body };
    if (body === OTHER_MEMBERSHIP) entry.name = text((raw as { name?: unknown })?.name, BODY_NAME_MAX);
    byKey.set(body, entry);
  }
  return [...MEMBERSHIP_BODIES.map((r) => r.key), OTHER_MEMBERSHIP].flatMap((k) => (byKey.has(k) ? [byKey.get(k)!] : []));
}

/** UKCP registration through the Society, which the UKCP module owns
 *  (lib/modules.ts): with it off, nobody holds it, whatever is stored. */
export function throughSociety(ukcpRegistered: boolean | null | undefined): boolean {
  return moduleOn("ukcp") && ukcpRegistered === true;
}

/**
 * The ONE wording of a person's UKCP registration, for the member's own account
 * and the staff record: "Through the Society" (the Society administers it), "Not
 * through the Society" only for somebody UKCP-registered elsewhere (a UKCP row in
 * Registered with), and "Not registered" for somebody who holds none. Saying
 * "not through us" of a person with no registration at all misleads.
 */
export function ukcpRegistrationLabel(through: boolean, registeredWith: unknown): string {
  if (through) return `Through the ${ORG_SHORT_NAME}`;
  return cleanRegisteredWith(registeredWith).some((r) => r.body === "UKCP") ? `Not through the ${ORG_SHORT_NAME}` : "Not registered";
}

/**
 * The columns one save of Registered with writes, from what was posted.
 *
 * 🛑 UKCP THROUGH THE SOCIETY IS DERIVED, NEVER ASKED: a member with
 * `ukcpRegistered` keeps UKCP whatever was posted (staff own it). UKCP's
 * number goes to `ukcp_number`. `accreditation` is the single value the
 * previous app version reads (EXPAND-CONTRACT: written until it is dropped).
 */
export function registersColumns(
  posted: readonly RegisteredEntry[],
  ukcpRegistered: boolean,
): { registeredWith: RegisteredEntry[]; ukcpNumber: string | null; accreditation: string | null } {
  let list = cleanRegisteredWith(posted);
  if (throughSociety(ukcpRegistered) && !list.some((r) => r.body === "UKCP")) list = cleanRegisteredWith([{ body: "UKCP" }, ...list]);
  const ukcp = list.find((r) => r.body === "UKCP");
  const registeredWith = list.map((r) => (r.body === "UKCP" ? { body: "UKCP" } : r));
  return { registeredWith, ukcpNumber: ukcp?.number ?? null, accreditation: legacyAccreditation(registeredWith) };
}

/** Registered with from an old single "Accreditation", as the migration
 *  carried it across (20261106T123301): UKCP, BACP, else a typed register
 *  for the member to name. */
export function registersFromLegacy(accreditation: string | null | undefined): RegisteredEntry[] {
  const v = (accreditation ?? "").trim().toUpperCase();
  if (!v) return [];
  return v.includes("UKCP") ? [{ body: "UKCP" }] : v.includes("BACP") ? [{ body: "BACP" }] : [{ body: ANOTHER_REGISTER, name: "" }];
}

/** The one value the old single "Accreditation" held, from the list. */
export function legacyAccreditation(list: readonly RegisteredEntry[]): string | null {
  if (list.some((r) => r.body === "UKCP")) return "UKCP";
  if (list.some((r) => r.body === "BACP")) return "BACP";
  return list.length > 0 ? "Other" : null;
}

/** A register as a listing shows it. */
export type RegisterShown = { key: string; label: string; short: string; full: string; number: string; viaSea: boolean; url: string | null };
/** A membership as a listing shows it. */
export type MembershipShown = { key: string; label: string; short: string; full: string };

/**
 * Registered with as a listing shows it: UKCP first and "through the <short name>" for
 * a member the Society registers, UKCP's number from `ukcp_number`, and the
 * typed register under the name typed. A typed row with no name says nothing,
 * so it is left out.
 */
export function registersShown(stored: unknown, held: { ukcpNumber?: string | null; ukcpRegistered?: boolean }): RegisterShown[] {
  const via = throughSociety(held.ukcpRegistered);
  const list = cleanRegisteredWith(via ? [{ body: "UKCP" }, ...(Array.isArray(stored) ? stored : [])] : stored);
  return list.flatMap((r): RegisterShown[] => {
    if (r.body === ANOTHER_REGISTER) {
      const name = r.name ?? "";
      return name ? [{ key: ANOTHER_REGISTER, label: name, short: name, full: name, number: r.number ?? "", viaSea: false, url: null }] : [];
    }
    const b = REGISTERS.find((x) => x.key === r.body)!;
    const number = (r.body === "UKCP" ? held.ukcpNumber : r.number)?.trim() ?? "";
    return [{ key: b.key, label: b.label, short: b.short, full: b.full, number, viaSea: r.body === "UKCP" && via, url: b.register(number) }];
  });
}

/** Member of as a listing shows it; a typed "Other" with no name is left out. */
export function membershipsShown(stored: unknown): MembershipShown[] {
  return cleanMemberOf(stored).flatMap((m): MembershipShown[] => {
    if (m.body === OTHER_MEMBERSHIP) return m.name ? [{ key: OTHER_MEMBERSHIP, label: m.name, short: m.name, full: m.name }] : [];
    const b = MEMBERSHIP_BODIES.find((x) => x.key === m.body)!;
    return [{ key: b.key, label: b.label, short: b.short, full: b.full }];
  });
}

/** One register as words: "UKCP 2011166432, through the <short name>", "BACP 123456". */
export const registerWords = (r: RegisterShown): string => `${r.label}${r.number ? ` ${r.number}` : ""}${r.viaSea ? `, through the ${ORG_SHORT_NAME}` : ""}`;

/** The results row's line: the registers' short names, "UKCP, BACP". */
export const registersShort = (shown: readonly RegisterShown[]): string => shown.map((r) => r.short).join(", ");

/** The keys a listing answers to in a filter group: typed names never. */
export const filterKeysOf = (shown: readonly { key: string }[]): string[] =>
  shown.map((s) => s.key).filter((k) => k !== ANOTHER_REGISTER && k !== OTHER_MEMBERSHIP);

/** Every name the search box finds a listing by: label, full and short, and
 *  the typed names. */
export const bodyWordsOf = (shown: readonly { label: string; full: string; short: string }[]): string =>
  [...new Set(shown.flatMap((s) => [s.label, s.full, s.short]))].join(" ");

/** A key's label for a rail option; the key itself when unknown. */
export function bodyLabel(key: string): string {
  return REGISTERS.find((b) => b.key === key)?.label ?? MEMBERSHIP_BODIES.find((b) => b.key === key)?.label ?? key;
}

// The form fields, shared by the account page, the welcome wizard and their
// routes (components/site/RegistersField.astro draws them).
export const REGISTERS_SUBMITTED_FIELD = "registersSubmitted";
export const REG_TICK = "reg:";
export const REG_NUMBER = "reg-number:";
export const REG_ANOTHER_NAME = "reg-another-name";
export const MEMBER_TICK = "member:";
export const MEMBER_OTHER_NAME = "member-other-name";

/** Both lists from a posted form, or undefined when the form did not carry them. */
export function registersFromForm(form: { has(k: string): boolean; get(k: string): unknown }): { registeredWith: RegisteredEntry[]; memberOf: MembershipEntry[] } | undefined {
  if (!form.has(REGISTERS_SUBMITTED_FIELD)) return undefined;
  const s = (k: string) => (form.has(k) ? String(form.get(k) ?? "") : "");
  const on = (k: string) => form.has(k);
  const registeredWith = [...REGISTERS.map((r) => r.key), ANOTHER_REGISTER]
    .filter((k) => on(`${REG_TICK}${k}`))
    .map((k) => ({ body: k, number: s(`${REG_NUMBER}${k}`), ...(k === ANOTHER_REGISTER ? { name: s(REG_ANOTHER_NAME) } : {}) }));
  const memberOf = [...MEMBERSHIP_BODIES.map((r) => r.key), OTHER_MEMBERSHIP]
    .filter((k) => on(`${MEMBER_TICK}${k}`))
    .map((k) => ({ body: k, ...(k === OTHER_MEMBERSHIP ? { name: s(MEMBER_OTHER_NAME) } : {}) }));
  return { registeredWith: cleanRegisteredWith(registeredWith), memberOf: cleanMemberOf(memberOf) };
}

/** The single "Accreditation" the previous app version reads and writes.
 *  EXPAND-CONTRACT: written from Registered with (`legacyAccreditation`)
 *  until a later release drops the column. */
export const ACCREDITATIONS: string[] = ["UKCP", "BACP", "Other"];
export type Accreditation = "UKCP" | "BACP" | "Other";

/**
 * The blank option's label on every accreditation picker.
 *
 * 🛑 "None", NOT AN EM DASH: every picker says the same word, and a bare dash is
 * read out as nothing useful, or as "minus", by a screen reader. It is also a
 * real answer: plenty of members hold no accreditation.
 */
export const ACCREDITATION_NONE_LABEL = "None";

/**
 * Which option an accreditation picker should pre-select for a stored value.
 *
 * 🛑 ONE MATCHER FOR EVERY PICKER. Pickers that disagree about a legacy value
 * such as "UKCP 2011166432" show UKCP on one screen and None on another, and
 * confirming the wrong one writes a blank over an accreditation the Society
 * holds.
 *
 * A substring scan, because the free-text accreditations members arrived with
 * are written every possible way: "UKCP 2011166432", "UKCP no 09160668",
 * "n. 2022288103" (examples `updateOwnProfile` records against `ukcpNumber`).
 * Exact matching reads all three as unaccredited; the scan reads the first two
 * correctly and falls the third through to "Other", the honest answer for a
 * number with no body attached.
 *
 * Empty stays empty: "no accreditation" is an answer, and coercing it to
 * "Other" invents one.
 */
export function accreditationChoice(stored: string | null | undefined): string {
  const value = (stored ?? "").trim();
  if (!value) return "";
  // In list order, so "UKCP 2011166432" answers UKCP rather than the "Other"
  // that also appears in the list.
  return ACCREDITATIONS.find((a) => value.toUpperCase().includes(a.toUpperCase())) ?? "Other";
}

// Therapy languages the directory facets on: the languages a member offers
// therapy in. English is included (most members work in English, but the Society
// has international members who may offer therapy only in another language).
//
// 🛑 BRITISH SIGN LANGUAGE IS A LANGUAGE, and sits here rather than among the
// access features: a therapist who signs offers therapy in BSL, which is what a
// Deaf client searches for. Second in the list so it is not buried.
export const LANGUAGES: string[] = [
  "English", "British Sign Language", "French", "German", "Italian", "Spanish", "Portuguese", "Dutch", "Russian",
  "Polish", "Greek", "Turkish", "Arabic", "Mandarin", "Cantonese", "Hindi", "Urdu",
  "Punjabi", "Bengali", "Farsi", "Hebrew", "Swedish", "Norwegian", "Danish", "Romanian", "Hungarian",
];

// 🛑 No membership tier vocabulary here: tiers are rows, read from
// `membership_tiers`, and travel as `MembershipTierOption` (type in
// lib/membership-tiers.ts, loader `listTierOptions()` in services/membership.ts;
// the admin island gets it from `/api/members` and `/api/membership-tiers`).
// A hand-named constant gives a new tier a "—" badge in People and no entry in
// either CSV. Don't reintroduce one.

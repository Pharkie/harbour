/**
 * The equality monitoring questions, transcribed from design §79
 * (`components/screen-equality.jsx`).
 *
 * Client-safe and canonical: the form renders this, the service validates
 * against it and the report counts by it, so an option cannot exist in one place
 * and not another. `src/admin/**` cannot import `src/services/**`, which is why
 * the vocabulary lives here.
 *
 * 🛑 The stored value IS the reported value. Renaming a `value` after a cycle has
 * been asked splits one group into two in the report, silently.
 */

/** Every set carries this, and it is a real answer rather than the absence of one. */
export const PREFER_NOT_TO_SAY = "prefer-not-to-say";

export type EqualityOption = { value: string; label: string };

export type EqualityQuestion = {
  /** The column it is stored in, and the key the form posts. */
  key: EqualityQuestionKey;
  /** "01"…"07", shown beside the question as design draws it. */
  number: string;
  question: string;
  /**
   * Two or three words for the report's instrument row, where the question
   * itself does not fit: "Household occupation", not "What was the occupation
   * of the main earner in your household when you were 14?".
   *
   * 🛑 A LABEL, NOT A SECOND WORDING OF THE QUESTION. The member never reads it
   * (the survey asks the question in full); it names the axis for somebody
   * scanning seven small charts, and the table under them carries the question
   * as asked.
   */
  short: string;
  options: readonly EqualityOption[];
  /** Columns per row on a wide screen. One column where the options are long. */
  columns: 1 | 2 | 3;
  /**
   * The free-text box beside an "another …" option: an Other with nowhere to
   * write tells the Society that a person exists and nothing else (§79).
   *
   * `label` is the box's visible label (a name, never an instructing
   * placeholder, which copy-style.md cuts). The box appears only when the member
   * picks `shownFor` (EqualitySurvey.astro).
   */
  describe?: { key: EqualityDescribeKey; label: string; shownFor: string };
};

export const EQUALITY_QUESTION_KEYS = [
  "ageBand",
  "gender",
  "genderMatchesBirthSex",
  "ethnicGroup",
  "disability",
  "religion",
  "earnerOccupation",
] as const;
export type EqualityQuestionKey = (typeof EQUALITY_QUESTION_KEYS)[number];

export const EQUALITY_DESCRIBE_KEYS = ["genderDescribe", "ethnicDescribe", "religionDescribe"] as const;
export type EqualityDescribeKey = (typeof EQUALITY_DESCRIBE_KEYS)[number];

const say = { value: PREFER_NOT_TO_SAY, label: "Prefer not to say" } as const;

export const EQUALITY_QUESTIONS: readonly EqualityQuestion[] = [
  {
    key: "ageBand",
    number: "01",
    short: "Age",
    question: "How old are you?",
    columns: 3,
    options: [
      { value: "under-25", label: "Under 25" },
      { value: "25-34", label: "25–34" },
      { value: "35-44", label: "35–44" },
      { value: "45-54", label: "45–54" },
      { value: "55-64", label: "55–64" },
      { value: "65-74", label: "65–74" },
      { value: "75-plus", label: "75 or over" },
      say,
    ],
  },
  {
    key: "gender",
    number: "02",
    short: "Gender",
    question: "What is your gender?",
    columns: 2,
    options: [
      { value: "woman", label: "Woman" },
      { value: "man", label: "Man" },
      { value: "non-binary", label: "Non-binary" },
      { value: "another-way", label: "I describe it another way" },
      say,
    ],
    describe: {
      key: "genderDescribe",
      label: "Describe your gender",
      shownFor: "another-way",
    },
  },
  {
    key: "genderMatchesBirthSex",
    number: "03",
    short: "Gender and birth sex",
    question: "Is the gender you identify with the same as the sex you were registered at birth?",
    columns: 3,
    options: [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
      say,
    ],
  },
  {
    key: "ethnicGroup",
    number: "04",
    short: "Ethnic group",
    question: "What is your ethnic group?",
    columns: 2,
    options: [
      { value: "asian", label: "Asian or Asian British" },
      { value: "black", label: "Black, African, Caribbean or Black British" },
      { value: "mixed", label: "Mixed or multiple ethnic groups" },
      { value: "white", label: "White" },
      { value: "another-group", label: "Another ethnic group" },
      say,
    ],
    describe: {
      key: "ethnicDescribe",
      label: "Describe your ethnic background",
      shownFor: "another-group",
    },
  },
  {
    key: "disability",
    number: "05",
    short: "Disability",
    question: "Do you consider yourself to have a disability or a long-term health condition?",
    columns: 3,
    options: [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
      say,
    ],
  },
  {
    key: "religion",
    number: "06",
    short: "Religion or belief",
    question: "What is your religion or belief?",
    columns: 2,
    options: [
      { value: "none", label: "No religion" },
      { value: "buddhist", label: "Buddhist" },
      { value: "christian", label: "Christian" },
      { value: "hindu", label: "Hindu" },
      { value: "jewish", label: "Jewish" },
      { value: "muslim", label: "Muslim" },
      { value: "sikh", label: "Sikh" },
      { value: "another-belief", label: "Another religion or belief" },
      say,
    ],
    // 🛑 §79's own rule applies here too: "Every 'another …' has a describe field
    // beside it". A religion question is the last place to tell somebody their
    // answer does not fit in the boxes.
    describe: {
      key: "religionDescribe",
      label: "Describe your religion or belief",
      shownFor: "another-belief",
    },
  },
  {
    key: "earnerOccupation",
    number: "07",
    short: "Household occupation",
    question: "What was the occupation of the main earner in your household when you were 14?",
    columns: 1,
    options: [
      { value: "professional", label: "Professional, e.g. doctor, teacher, solicitor" },
      { value: "senior-manager", label: "Senior manager or administrator" },
      { value: "clerical", label: "Clerical, sales or service work" },
      { value: "skilled-manual", label: "Skilled or manual work" },
      { value: "unemployed", label: "Long-term unemployed, or never worked" },
      say,
    ],
  },
];

/**
 * The facts that sit above the first question, in design's own words.
 *
 * 🛑 Named in the copy-style exceptions: each is a mechanism rather than a
 * reassurance, and the last one states a price the member is about to pay. Do
 * not shorten them into a badge.
 *
 * The second exists because five coarse facts from the member's record are
 * written onto the response as it is recorded (`EQUALITY_STAMPS` below), so the
 * report can cross a protected characteristic with a region or a membership
 * type. "Not linked to you" stays true (none of them points back), but a member
 * is entitled to know what travels with their answers before they answer.
 */
export const EQUALITY_CONSENT_FACTS: readonly { lead: string; rest: string }[] = [
  {
    lead: "Your answers are separated from your membership record when you send them.",
    // "Nobody at the Society", never "the office": the Society is run by
    // volunteers, and it is the claim the architecture makes.
    rest: "Nobody at the Society can look up what you said, now or later.",
  },
  {
    lead: "Five details from your record are sent with your answers.",
    // Named in the order the report lists them, in the member's own terms —
    // "where your address places you" rather than "placed country and nation",
    // because the member typed an address and never saw a geocoder.
    rest: "Where your address places you, your membership type, your pronouns, whether you have told us about access needs, and how long you have been a member. Never your name.",
  },
  {
    lead: "Results are reported as totals.",
    rest: "Any group of fewer than ten people is reported as “fewer than 10”, so that nobody can be worked out from a table. If you describe yourself in your own words, those words are listed, without your name.",
  },
  {
    lead: "Because it is separated, it cannot be undone.",
    // The fact, and no instruction about what to do with it.
    rest: "There is no row with your name on it to come back and delete.",
  },
];

/**
 * The survey's own page: its heading, and the one sentence under it.
 *
 * 🛑 NO MEMBER EVER READS THE WORDS "EQUALITY MONITORING". "Membership survey"
 * is the name everywhere a member meets it: this heading, the rail entry, the
 * browser tab and the sentence below.
 *
 * 🛑 The code keeps the technical name on purpose. This file, its tables,
 * service, route and the aggregate report are equality monitoring, because that
 * is what the thing is (a diversity return with a suppression threshold), and a
 * renamed schema would leave nobody able to find it. `EQUALITY_PAGE_TITLE`
 * holding "Membership survey" is the boundary: the domain word on the left, the
 * member's word on the right.
 *
 * 🛑 It is a page of its own, between submit and the confirmation, never on a
 * page whose heading says the renewal is complete: it is either complete or it
 * is not. The sentence under the heading says why the questions are asked (of
 * every member, every year).
 *
 * Here rather than in the component because the resolver needs the heading for
 * the page's `<title>`, the frame for the `<h1>` and the rail for its entry: one
 * string, three files.
 */
export const EQUALITY_PAGE_TITLE = "Membership survey";
export const EQUALITY_PAGE_LEDE =
  "We ask every member a few questions about themselves each year, to get a better idea of the diversity of the membership. This is optional, but we appreciate you filling it out if possible.";

/** The suppression threshold. Design rule 03. */
export const SUPPRESSION_THRESHOLD = 10;
export const SUPPRESSED_LABEL = "fewer than 10";

/**
 * 🛑 THE DENOMINATOR FLOOR. If fewer than this many people match the filter the
 * report is showing, the view shows NOTHING: no suppressed cells, no response
 * count, no chart, no stat tile.
 *
 * A different guard from `suppress()`. Per-cell suppression alone leaks the
 * moment the report can be sliced: two filters one facet apart differ by one
 * person, and subtracting one view from the other hands back the hidden cell.
 *
 * 🛑 Ten, not five. A view of five to nine people can clear no cell, so the only
 * figures it publishes are the ZEROS, and a zero says "none of these named
 * people chose this". A view that cannot publish a count is not drawn.
 *
 * One named constant the office can move; `tests/unit/equality-separation.test.ts`
 * refuses to let it go below `SUPPRESSION_THRESHOLD`.
 *
 * 🛑 And nothing further: a determined admin drilling down is not defended
 * against 100%. No query logging, no cap on ticked facets, no differencing
 * detector. Every guard here is a publication rule of the same family as
 * `suppress()`.
 */
export const EQUALITY_MIN_PEOPLE = 10;

/**
 * 🛑 EVERY PUBLISHED FIGURE IS ROUNDED TO THE NEAREST FIVE. The last guard, not
 * a presentational choice.
 *
 * The floor refuses a small view, and refusing a selection that names a value
 * fewer than ten people hold stops the pair of views that differ by one person.
 * Neither closes inclusion-exclusion over TWO dimensions: `{UK, Ireland} × {UK
 * member, International}` and its three neighbours are each drawable, and their
 * alternating sum is the size of one conjunction, which may be three. A floor on
 * every conjunction is combinatorial and a detector is ruled out; rounding
 * closes it, because four rounded figures do not subtract to a person.
 *
 * The cost is the last digit: "about 40" rather than 41, which is what a
 * diversity return is read for, and the table says so in one line above itself.
 *
 * 🛑 ROUND AFTER SUPPRESSING, NEVER BEFORE. `suppress()` decides on the true
 * count: a group of eight is hidden because eight people are eight people, and
 * rounding it to ten first would publish it.
 */
export const EQUALITY_ROUNDING = 5;

/** A published headcount: rounded to the nearest `EQUALITY_ROUNDING`, half up. */
export const roundFigure = (n: number): number => Math.round(n / EQUALITY_ROUNDING) * EQUALITY_ROUNDING;

/**
 * The count a FACET option may print.
 *
 * 🛑 The suppression threshold, not the floor, because this is the number the
 * member was promised: the survey's "Good to know" panel says a group of fewer
 * than ten is reported as "fewer than 10". A masked count renders as a dash,
 * and the option still ticks.
 *
 * 🛑 A masked count on a ticked option makes the view undrawable. Otherwise
 * "tick all nine countries" and "all nine but Jersey" both draw, every cell far
 * above the threshold, and the difference between the two tables is one
 * member's answers. It composes across dimensions, because each option is
 * counted under the rest of the filter.
 */
export const EQUALITY_FACET_MASK = SUPPRESSION_THRESHOLD;

/**
 * What is stamped onto a response as it is recorded — six columns, five facts a
 * member would count, and never a member id.
 *
 * 🛑 STAMPED AT WRITE TIME BECAUSE THERE IS NO SECOND CHANCE. `equality_responses`
 * has no route to a person and must never gain one, so a fact not written beside
 * the answers when they are given can never be added afterwards. That is also
 * why this list is closed and coarse: every value here is a BAND or a name from a
 * short list, because the row is permanent, unowned and unerasable, and free text
 * in it would identify somebody for ever.
 *
 * 🛑 THE ACCESS FIELD IS THE MEMBER'S OWN. `members.access_needs` — what THEY
 * need — never the directory's Access facets, which describe the premises where
 * they see clients. Stamping the premises would answer a question nobody asked.
 */
export const EQUALITY_FACET_KEYS = ["country", "ukNation", "tier", "pronouns", "accessNeeds", "yearsBand"] as const;
export type EqualityFacetKey = (typeof EQUALITY_FACET_KEYS)[number];

export const isEqualityFacetKey = (s: string): s is EqualityFacetKey => (EQUALITY_FACET_KEYS as readonly string[]).includes(s);

/** The column each facet reads, and how the report heads it. */
export const EQUALITY_STAMPS: Record<EqualityFacetKey, { column: string; label: string }> = {
  country: { column: "stamped_country", label: "Country" },
  ukNation: { column: "stamped_uk_nation", label: "UK nation" },
  tier: { column: "stamped_tier", label: "Membership" },
  pronouns: { column: "stamped_pronouns", label: "Pronouns" },
  accessNeeds: { column: "stamped_access_needs", label: "Access needs" },
  yearsBand: { column: "stamped_years_band", label: "Years a member" },
};

/**
 * Pronouns are FREE TEXT on the member record (§67, §77 — "a four-option select
 * is a smaller wrong answer than no field at all"), and free text cannot be
 * stamped: it would put an identifying string in a permanent unowned row, and it
 * would make a facet with two hundred options and no two the same.
 *
 * So the stamp is a band. The three forms that carry most of the register get
 * their own, everything else somebody actually wrote is "Another form" — which
 * is a real answer and not an absence — and a member who has not filled the
 * field in is "Not recorded". "she/they" and the like land in "Another form"
 * deliberately: they are neither of the two they are built from.
 */
export const PRONOUN_BANDS = ["she/her", "he/him", "they/them", "Another form", "Not recorded"] as const;
export type PronounBand = (typeof PRONOUN_BANDS)[number];

export function pronounBand(raw: string | null | undefined): PronounBand {
  const s = (raw ?? "").toLowerCase().replace(/\s+/g, "");
  if (!s) return "Not recorded";
  if (s === "she/her" || s === "she/hers" || s === "she") return "she/her";
  if (s === "he/him" || s === "he/his" || s === "he") return "he/him";
  if (s === "they/them" || s === "they/theirs" || s === "they") return "they/them";
  return "Another form";
}

/**
 * Access and communication needs are free text too, and the same rule applies
 * with more force: "I use a hearing loop and read Welsh" names one person. The
 * stamp is whether the member has told the Society anything at all, which is the
 * fact the report can act on — how many people with access needs are
 * international members, and so on — without carrying the words.
 */
export const ACCESS_BANDS = ["Recorded", "None recorded"] as const;
export type AccessBand = (typeof ACCESS_BANDS)[number];

export const accessBand = (raw: string | null | undefined): AccessBand => ((raw ?? "").trim() ? "Recorded" : "None recorded");

/**
 * How long they have been a member, banded. Banded rather than a year, because a
 * join year is a near-unique fact about somebody in a register of seven hundred,
 * and because the question the Society asks is "are newer members different from
 * long-standing ones", which a band answers.
 */
export const YEARS_BANDS = ["Under a year", "1–3 years", "4–9 years", "10 years or more", "Not recorded"] as const;
export type YearsBand = (typeof YEARS_BANDS)[number];

export function yearsBand(startedAt: Date | string | null | undefined, now: Date = new Date()): YearsBand {
  if (!startedAt) return "Not recorded";
  const started = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(started.getTime())) return "Not recorded";
  const years = (now.getTime() - started.getTime()) / (365.2425 * 24 * 60 * 60 * 1000);
  if (years < 1) return "Under a year";
  if (years < 4) return "1–3 years";
  if (years < 10) return "4–9 years";
  return "10 years or more";
}

/** The cycle a date falls in. Members are asked at most once per cycle. */
export function equalityCycle(now: Date = new Date()): string {
  return String(now.getUTCFullYear());
}

export function equalityQuestion(key: EqualityQuestionKey): EqualityQuestion {
  const q = EQUALITY_QUESTIONS.find((x) => x.key === key);
  if (!q) throw new Error(`unknown equality question: ${key}`);
  return q;
}

/** Whether a posted value is one this question actually offers. */
export function isValidAnswer(key: EqualityQuestionKey, value: string): boolean {
  return equalityQuestion(key).options.some((o) => o.value === value);
}

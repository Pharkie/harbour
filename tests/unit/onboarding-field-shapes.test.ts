import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, ACCESS_OPTIONS, CONCESSION_OPTIONS, SPECIALIST_TRAINING_OPTIONS } from "../../src/lib/directory-fields.js";
import { joinLanguages, splitLanguages } from "../../src/lib/languages.js";
import { CLIENT_TYPE_OPTIONS, LANGUAGES, SETTING_OPTIONS, WORK_TYPE_OPTIONS } from "../../src/lib/member-options.js";

/**
 * 🛑 THE WIZARD MUST COLLECT THE RIGHT DATA IN THE RIGHT SHAPE.
 *
 * A form that hand-writes a vocabulary instead of importing it drifts from the
 * list the DIRECTORY FILTERS on: `languages` as one free-text box when it is
 * really a canonical tick-list plus an "Other" tail, or a field with no
 * database column at all. That is worse than untidy — `languageOptions()`
 * builds the Languages facet from the stored strings, so free text mints a
 * one-member filter per spelling.
 *
 * These tests read the wizard's own source and fail if an option list is typed
 * out rather than imported. A regex over source is a blunt instrument; it is the
 * right one here, because the thing being prevented is literally "somebody wrote
 * the values out again".
 */
const read = (p: string): string => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

/** Source with comments stripped — a value NAMED in a comment explaining why it
 *  is imported is not the copy this guards against. */
const code = (p: string): string =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const LISTING_ABOUT = "src/components/site/onboarding/StepListingAbout.astro";
const LISTING_WHERE = "src/components/site/onboarding/StepListingWhere.astro";
const API_ABOUT = "src/pages/api/welcome/listing-about.ts";
// The practice addresses ride the step's one form into API_WHERE, which hands
// them to services/work-location-save.ts, shared with /account/profile. The
// access ticks are filtered through ACCESS_OPTIONS there rather than here, so
// the guard below covers this route's own vocabulary (settings) and WORK_SAVE
// covers theirs.
const API_WHERE = "src/pages/api/welcome/listing-where.ts";
const WORK_SAVE = "src/services/work-location-save.ts";
/** The address cards themselves, shared by step 4c, /account/profile and the
 *  admin record. */
const PLACE_LIST = "src/components/PlaceList.tsx";
/**
 * "Where you see clients", shared by the wizard's listing step, /account/profile
 * and the admin record, which drew its own control until round three.
 *
 * 🛑 THE GUARD FOLLOWED THE MARKUP INTO THE .tsx. The Astro file is a four-line
 * mount now; pointing this at it would pass by finding nothing, which is exactly
 * how a source-regex test rots (the same lesson the `settings` and access-line
 * cases below already carry).
 */
const PRACTICE_MODE_FIELD_FILE = "src/components/PracticeModeField.tsx";

describe("the wizard imports its vocabularies rather than typing them", () => {
  const cases: [string, string[], string][] = [
    ["areas of experience", AREAS_OF_EXPERIENCE_OPTIONS, LISTING_ABOUT],
    ["also trained in", ALSO_TRAINED_IN_OPTIONS, LISTING_ABOUT],
    ["specialist trainings", SPECIALIST_TRAINING_OPTIONS, LISTING_ABOUT],
    ["concessions", CONCESSION_OPTIONS, LISTING_ABOUT],
    ["client types", CLIENT_TYPE_OPTIONS, LISTING_ABOUT],
    ["work types", WORK_TYPE_OPTIONS, LISTING_ABOUT],
    ["languages", LANGUAGES, LISTING_ABOUT],
    // 🛑 THE SETTINGS GUARD FOLLOWED THE QUESTION TO 3b. Where a member sees
    // clients is asked there now, so pointing this at LISTING_WHERE would pass
    // by finding nothing — the way a source-regex test rots, which is the same
    // lesson the access line below records. The step that draws it is the step
    // that has to import it.
    ["settings", SETTING_OPTIONS, LISTING_ABOUT],
    ["settings", SETTING_OPTIONS, PRACTICE_MODE_FIELD_FILE],
    // The access ticks moved into the shared card list with the rest of the
    // address markup; guarding LISTING_WHERE for them would now pass by finding
    // nothing, which is the way a source-regex test rots.
    ["access features", ACCESS_OPTIONS, PLACE_LIST],
  ];

  it.each(cases)("does not write the %s values out as literals", (_name, options, file) => {
    const src = code(file);
    // Comments are stripped first: naming a value while explaining why it is
    // imported is not the mistake. Writing it into the markup is.
    const literals = options.filter((o) => src.includes(`"${o}"`) || src.includes(`'${o}'`));
    expect(literals, `hand-copied into ${file} instead of imported`).toEqual([]);
  });

  /**
   * 🛑 AND THE THREE ANSWERS THEMSELVES ARE IMPORTED. The control renders
   * `PRACTICE_MODES` rather than `SETTING_OPTIONS`, so the case above, which
   * asks whether "In person" and "Online" are typed out, has nothing to find
   * in this file and would go on passing while somebody hand-wrote "In person
   * and online" into the markup. The values it actually draws are the ones
   * worth guarding: the mapping from an answer to the stored array lives in
   * the vocabulary, and a typed label is a radio that posts a value no route
   * can read.
   */
  it("draws the three answers from PRACTICE_MODES rather than typing them", async () => {
    const { PRACTICE_MODES } = await import("../../src/lib/member-options.js");
    const src = code(PRACTICE_MODE_FIELD_FILE);
    expect(src, "the control does not import the answers").toContain("PRACTICE_MODES");
    const typed = PRACTICE_MODES.filter((m) => src.includes(`"${m.label}"`) || src.includes(`'${m.label}'`));
    expect(typed.map((m) => m.label), `hand-copied into ${PRACTICE_MODE_FIELD_FILE} instead of imported`).toEqual([]);
  });

  // 🛑 API_WHERE IS NOT IN THIS LIST, AND ITS ABSENCE IS THE POINT. That route
  // reads no vocabulary of its own: the `setting:` boxes are on 3b and the
  // addresses are filtered by services/work-location-save.ts (WORK_SAVE,
  // guarded separately). Listing it here would demand an import nothing uses,
  // held in place by a test asserting it exists.
  it.each([API_ABOUT])("%s filters posted values through an imported list", (file) => {
    const src = code(file);
    // Every save route must import from the canonical modules. A route that
    // imports neither is writing whatever the form posted.
    expect(src).toMatch(/from "\.\.\/\.\.\/\.\.\/lib\/(directory-fields|member-options)\.js"/);
  });

  it("the addresses route imports no vocabulary, because it reads none", () => {
    const src = code(API_WHERE);
    expect(src, "if this route starts reading a tick-box group again, put it back in the case above").not.toMatch(/member-options\.js/);
  });

  it("the shared address save filters access ticks through ACCESS_OPTIONS", () => {
    // It writes a public claim about whether somebody can get through a door,
    // for BOTH pages that ask. Whatever the form posted is not that.
    expect(code(WORK_SAVE)).toMatch(/from "\.\.\/lib\/directory-fields\.js"/);
  });
});

describe("languages round-trip exactly as the account page does it", () => {
  it("splits the stored string into the canonical ticks and the rest", () => {
    const { known, other } = splitLanguages("English, Galician, British Sign Language, Twi");
    expect(known).toEqual(["English", "British Sign Language"]);
    expect(other).toBe("Galician, Twi");
  });

  it("keeps British Sign Language in the tick-list, where §78 put it", () => {
    // It is a language, not an accessibility feature. Typed free-hand it lands
    // in "other" and drops out of the facet it belongs to.
    expect(LANGUAGES).toContain("British Sign Language");
    expect(ACCESS_OPTIONS).not.toContain("British Sign Language");
  });

  it("rejoins without losing or duplicating anything", () => {
    const stored = "English, French, Galician";
    const { known, other } = splitLanguages(stored);
    expect(joinLanguages(known, other)).toBe(stored);
  });

  it("survives a member with no languages at all", () => {
    expect(splitLanguages(null)).toEqual({ known: [], other: "" });
    expect(joinLanguages([], "")).toBe("");
  });
});

/**
 * 🛑 THE WIZARD MUST NOT THROW AWAY SOMETHING SOMEBODY TYPED.
 *
 * A practice address in a `<form>` of its own is not carried by the page's own
 * "Save and continue", the button a wizard trains you to press, so a corrected
 * town is discarded on the way to step 5, in silence. The usual catch is an
 * unsaved-changes prompt, and this flow cannot have one, because it has to work
 * with JavaScript off.
 *
 * A regex over markup is a blunt instrument, and it is the right one here for
 * the same reason the vocabulary tests above use one: the mistake being
 * prevented is literally "somebody added a second form, or a field outside the
 * only one". Both are invisible at review and silent at run time.
 */
describe("🛑 step 4c posts every control it renders", () => {
  const where = read(LISTING_WHERE);
  const list = read(PLACE_LIST);

  it("declares exactly one form", () => {
    // A second <form> is the defect coming back: fields inside it stop being
    // carried by the page's primary button.
    expect(where.match(/<form\b/g) ?? []).toHaveLength(1);
    // And the shared card list must never declare one of its own — it is mounted
    // INSIDE both form pages, and HTML forbids nested forms.
    expect(list.match(/<form\b/g) ?? []).toHaveLength(0);
  });

  it("attaches every control the step itself draws to whereForm", () => {
    const controls = where.match(/<(input|button)\b[^>]*>/g) ?? [];
    // Sanity: the regex must be finding the controls at all, or this passes by
    // matching nothing.
    expect(controls.length).toBeGreaterThan(3);
    const orphans = controls.filter((c) => !c.includes('form="whereForm"'));
    expect(orphans, 'a control without form="whereForm" silently does not post').toEqual([]);
  });

  /**
   * 🛑 THE SAME GUARANTEE, FOLLOWED INTO THE SHARED COMPONENT. Most of what step
   * 4c renders is `components/PlaceList.tsx`, mounted as an island, so the
   * assertion above does not reach the address fields, where a field outside
   * its form loses a corrected town. In there the form id arrives as a prop, so
   * what has to be true is that every field and every submit names it.
   */
  it("attaches every field and submit in the shared card list to its form prop", () => {
    const controls = list.match(/<input\b[\s\S]*?\/>|<button\b[\s\S]*?>/g) ?? [];
    expect(controls.length).toBeGreaterThan(6);
    const orphans = controls.filter((c) => {
      // A `type="button"` is script-only — it must NOT submit anything, so it
      // has no business naming a form.
      if (/type="button"/.test(c)) return false;
      return !/\bform=\{/.test(c);
    });
    expect(orphans, "a field or submit in PlaceList without form={…} silently does not post").toEqual([]);
    // 🛑 THE POSTCODE IS A PLAIN INPUT, so the assertion names the field itself.
    // It is the one most likely to come back without a form.
    expect(list).toMatch(/named\("postcode"\)[\s\S]{0,80}form=\{formId\}/);
  });

  it("namespaces the address fields rather than spelling them out", () => {
    // One form cannot hold four fields called `town`. The names come from
    // lib/work-location-form.ts so the component and the routes cannot drift.
    expect(list).toMatch(/locationField\(/);
    expect(list).not.toMatch(/name="(town|postcode|addressLine|label)"/);
  });
});

/**
 * 🛑 ONE PLACE LIST, THREE MOUNTS. The wizard step, the member's account page
 * and the admin record all mount the same component, so a change to the list
 * on one screen carries through to the other two.
 *
 * A source test rather than a convention, because the failure mode is silent:
 * somebody adds a card to one screen and the other two simply go on as they
 * were. The e2e specs prove the three RENDER and ACT the same; this proves they
 * are the same component, which is what stops them drifting between reviews.
 */
describe("🛑 the place list is drawn once and mounted three times", () => {
  const MOUNTS = [
    "src/components/site/onboarding/StepListingWhere.astro",
    "src/pages/account/profile.astro",
    "src/admin/MemberWorkLocations.tsx",
  ];

  it.each(MOUNTS)("%s mounts the shared PlaceList", (path) => {
    const src = code(path);
    expect(src, `${path} does not import the shared place list`).toMatch(/from "[^"]*PlaceList"/);
    expect(src, `${path} does not render <PlaceList`).toMatch(/<PlaceList\b/);
  });

  it.each(MOUNTS)("%s does not draw address fields of its own", (path) => {
    const src = code(path);
    // The four names are the component's to write. A mount spelling any of them
    // out has started a second implementation of the thing this exists to stop.
    expect(src).not.toMatch(/locationField\(/);
    expect(src).not.toMatch(/locationAccessPrefix\(/);
  });
});

describe("no field is collected that has nowhere to go", () => {
  it("asks for the registers and their numbers on the listing step, not details, and saves them", () => {
    // UKCP's number is its row's number in Registered with, so it belongs on
    // the LISTING step and must reach the service. On the details step it
    // would be a field with nowhere to go.
    expect(read("src/components/site/onboarding/StepDetails.astro")).not.toMatch(/RegistersField|reg-number:/);
    expect(read("src/components/site/onboarding/StepListingAbout.astro")).toMatch(/<RegistersField/);
    expect(read("src/pages/api/welcome/listing-about.ts")).toContain("registers: registersFromForm(form)");
  });

  it("🛑 does not make the UKCP number a directory filter", () => {
    // Registered with already answers "is this person UKCP-registered?" and is
    // what the rail filters on. A facet on the NUMBER would be a filter with one
    // matching row per value.
    const filters = read("src/services/directory.ts");
    expect(filters).not.toMatch(/ukcpNumber\?:\s*string\[\]/);
  });

  it("saves the postal address it asks for", () => {
    // A field rendered and not passed to the service is typed, and thrown away.
    const api = read("src/pages/api/welcome/details.ts");
    expect(api).toContain('address: opt("address")');
    expect(api).toContain('addressLine2: opt("addressLine2")');
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 🛑 /account/profile MUST NOT THROW AWAY SOMETHING A MEMBER TYPED.
 *
 * "Save profile", the page's primary button, submits `profileForm`. A field in
 * a second `<form>`, or outside the only one without `form="profileForm"`, is
 * not carried by it: a member who types a new town into a location card and
 * presses Save profile watches the town revert, with nothing anywhere saying
 * the edit has gone.
 *
 * There is no unsaved-changes guard and there cannot be one — the section is
 * deliberately plain form POSTs so it works with JavaScript off.
 *
 * A regex over markup is a blunt instrument, and it is the right one here for
 * the same reason `onboarding-field-shapes.test.ts` uses one on step 3b: the
 * mistake being prevented is literally "somebody added a second form, or a field
 * outside the only one". Both are invisible at review and silent at run time.
 */
const PROFILE = "src/pages/account/profile.astro";
const read = (p: string): string => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

describe("🛑 /account/profile posts every control it renders", () => {
  const src = read(PROFILE);

  it("declares exactly one form", () => {
    // A second <form> is the defect: fields inside it stop being
    // carried by the page's primary button.
    expect(src.match(/<form\b/g) ?? []).toHaveLength(1);
  });

  it("posts it to the one route that saves the whole page", () => {
    expect(src).toContain('<form id="profileForm" method="POST" action="/api/account/profile">');
  });

  it("attaches every field and button to it", () => {
    const controls = src.match(/<(input|select|textarea|button|PostcodeCombobox|CheckboxGroupCapped)\b[^>]*>/g) ?? [];
    // Sanity: the regex must be finding the controls at all, or this passes by
    // matching nothing.
    expect(controls.length).toBeGreaterThan(20);
    // `type="button"` carries no data and submits nothing — the disclosure's
    // Cancel, which only closes the <details> it sits in.
    const orphans = controls.filter((c) => !c.includes('form="profileForm"') && !c.includes('type="button"'));
    expect(orphans, 'a control without form="profileForm" silently does not post').toEqual([]);
  });

  /**
   * 🛑 THE ADDRESS FIELDS LIVE IN `components/PlaceList.tsx`, the same list the
   * welcome/renewal wizard and the admin record draw, and the guard follows them.
   * Asserting `locationField(` in THIS file would fail for the right reason and
   * then be "fixed" by writing the names back out here, which is the drift the
   * shared component exists to end. `onboarding-field-shapes.test.ts` holds the
   * namespacing guard over the component itself; what belongs here is that this
   * page does not grow a second copy.
   */
  it("does not spell out address fields of its own", () => {
    expect(src).not.toMatch(/locationField\(/);
    expect(src).not.toMatch(/name="(town|postcode|addressLine|label)"/);
  });

  it("mounts the shared place list rather than drawing one", () => {
    expect(src).toMatch(/from "[^"]*PlaceList"/);
    expect(src).toMatch(/<PlaceList\b/);
  });

  it("🛑 declares a default submit FIRST, before anything with a name", () => {
    // Enter in a text field submits as if the form's FIRST submit button in tree
    // order had been clicked. Every other submit on this page carries a `name`
    // that means something to the save — a card's "Save this address", a
    // Remove — so without a plain save ahead of them, Enter in "Practice name"
    // would fire whichever of those happens to come first in the markup.
    //
    // The home-address toggle is a CHECKBOX inside the shared card (see
    // USE_HOME_FIELD), so it cannot be reached by Enter at all, but the rule
    // holds for every named submit the list renders.
    const submits = [...src.matchAll(/<button\b[^>]*type="submit"[^>]*>/g)].map((m) => m[0]);
    expect(submits.length).toBeGreaterThan(0);
    expect(submits[0], "the first submit button must be a plain save").not.toMatch(/name=/);
  });

  it("marks BOTH questions as having been put", () => {
    // Absent is not empty, twice over. The cards guard stops a post from
    // anywhere else reading as "every address cleared"; the access guard stops
    // an online-only member — for whom the whole section is absent — having
    // their stored access features wiped by a save that never asked.
    expect(src).toMatch(/name=\{LOCATIONS_SUBMITTED_FIELD\}/);
    expect(src).toMatch(/name=\{ACCESS_SUBMITTED_FIELD\}/);
  });

  /**
   * 🛑 AND THE CONTROLS INSIDE THE ISLAND STILL POST. The assertion above walks
   * this file's own markup, and most of the address controls are not in it — so
   * on its own it would go green over a place list whose every field had
   * lost its `form=`. The component's own guard is in
   * onboarding-field-shapes.test.ts; what this asserts is that this page hands
   * it the form id at all, which is the half only this file can see.
   */
  it("hands the shared list this page's form id", () => {
    expect(src).toMatch(/formId: "profileForm"/);
  });
});

import { describe, expect, it } from "vitest";

import { ACCREDITATIONS, ACCREDITATION_NONE_LABEL, accreditationChoice } from "../../src/lib/member-options.js";

/**
 * ONE ACCREDITATION MATCHER, so every screen pre-selects the same answer.
 *
 * Four rules over one stored value disagree:
 *
 *   · scanning the text for a known body → "UKCP"
 *   · comparing with `===`               → nothing
 *   · testing array membership           → "Other"
 *   · coercing everything, even ""       → "Other"
 *
 * 🛑 THE COST IS NOT COSMETIC. The wizard stores only a known value
 * (`updateOwnProfile`), so a member carrying the legacy value
 * "UKCP 2011166432" would see UKCP on their account page, "None" on the
 * wizard's listing step, and — on pressing Confirm and continue — have the
 * blank written back over an accreditation the Society had held for years.
 *
 * 🛑 THE CASES BELOW ARE THE SHAPES THE DATA ACTUALLY HAS, not invented ones.
 * `services/account.ts` records them against `ukcpNumber`, taken from real rows:
 * "UKCP 2011166432", "UKCP no 09160668", "n. 2022288103". They are why the rule
 * is a substring scan — exact matching reads all three as unaccredited.
 */
describe("accreditationChoice", () => {
  it("is empty for an empty value, because holding no accreditation is an answer", () => {
    // Coercing these to "Other" would let somebody open the editor on a member
    // who holds none, press Save, and invent one for them.
    for (const blank of [null, undefined, "", "   "]) {
      expect(accreditationChoice(blank)).toBe("");
    }
  });

  it("answers a known body exactly as stored", () => {
    for (const a of ACCREDITATIONS) expect(accreditationChoice(a)).toBe(a);
  });

  it("reads the legacy free-text values a body is buried in", () => {
    expect(accreditationChoice("UKCP 2011166432")).toBe("UKCP");
    expect(accreditationChoice("UKCP no 09160668")).toBe("UKCP");
    expect(accreditationChoice("UKCP reg. 12345")).toBe("UKCP");
    // Case is not a fact about the accreditation.
    expect(accreditationChoice("bacp accredited")).toBe("BACP");
  });

  it("falls through to Other for a value with no body in it", () => {
    // A registration number with nothing saying whose it is. "Other" is the
    // honest answer: they hold something, and this cannot say what.
    expect(accreditationChoice("n. 2022288103")).toBe("Other");
    expect(accreditationChoice("Chartered")).toBe("Other");
  });

  it("never answers with anything outside the picker's own options", () => {
    // 🛑 THE POINT OF THE WHOLE FUNCTION. Every caller renders this value as a
    // `<select>` value, and a value with no matching `<option>` selects nothing
    // — a "None" the wizard would show and then save.
    const answers = ["UKCP 2011166432", "n. 2022288103", "BACP", "", "  ", "Other bodies"].map((v) => accreditationChoice(v));
    for (const a of answers) expect(a === "" || ACCREDITATIONS.includes(a)).toBe(true);
  });

  it("names the blank option with a word rather than a dash", () => {
    // A screen reader announces `<option value="">—</option>` as nothing useful
    // or as "minus".
    expect(ACCREDITATION_NONE_LABEL).toBe("None");
  });
});

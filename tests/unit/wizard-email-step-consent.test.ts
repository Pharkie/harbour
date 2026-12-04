import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * THE EMAIL STEP'S BOXES — THE DISPLAY HALF OF THE CONSENT RULE.
 *
 * 🛑 THE GATE IS `optIn && stored`, AND IT IS DELIBERATE. With
 * `checked={optIn && categories[key]}`, a member whose master switch is off
 * sees four empty boxes whatever their per-category rows hold. That reads like
 * a defect and is not, because that pairing is a REAL state — "Unsubscribe from
 * everything" in an email footer flips the master alone (`recordUnsubscribe`)
 * and leaves the categories exactly as the member set them. Pre-ticking from
 * storage would put ticks in four consent boxes for somebody who has just
 * unsubscribed, and one press of "Confirm and continue" would put them back on
 * the list.
 *
 * Confirming over those empty boxes must not write four explicit falses over
 * answers the screen never showed: the route sees to that, and
 * `tests/integration/wizard-email-consent.integration.test.ts` pins it.
 *
 * 🛑 SOURCE ASSERTIONS, FOR THE REASON `onboarding-training-step.test.ts` GIVES.
 * `tsc` does not parse .astro, nothing in this suite renders one, and a shoot
 * photographs a resting page — so the only thing standing between this decision
 * and a well-meaning "fix" is the file itself. The two tests below are the two
 * ways the decision can be lost: dropping the gate, or reintroducing a master
 * switch for the member to press.
 */
const SRC = readFileSync(new URL("../../src/components/site/onboarding/StepEmail.astro", import.meta.url), "utf8");

/** The template half. The frontmatter is TypeScript and may mention anything. */
const BODY = SRC.split("---").slice(2).join("---");
/** …with the explanatory comments removed, so a comment cannot satisfy a test. */
const MARKUP = BODY.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

/** The one category checkbox the step draws, four times. */
const CHECKBOX = MARKUP.slice(MARKUP.indexOf('type="checkbox"'), MARKUP.indexOf('type="checkbox"') + 200);

describe("the wizard's email step draws consent boxes it is entitled to draw", () => {
  it("🛑 ticks a category ONLY when the master switch is on as well", () => {
    // Both operands, in one expression. `checked={categories[key]}` alone is the
    // accidental resubscribe; `checked={optIn}` alone would tick all four for
    // anybody consenting to anything.
    const checked = CHECKBOX.slice(CHECKBOX.indexOf("checked="));
    expect(checked, "the master switch has to be part of the condition").toMatch(/checked=\{[^}]*\boptIn\b[^}]*\}/);
    expect(checked, "…and so do the member's own stored answers").toMatch(/checked=\{[^}]*categories\[[^\]]+\][^}]*\}/);
    expect(checked, "the two are ANDed: either one alone is a different defect").toMatch(/checked=\{[^}]*&&[^}]*\}/);
  });

  it("🛑 defaults a member who has never been asked to nothing ticked, not everything", () => {
    // `members.marketing_opt_in` DEFAULTS TO TRUE in the schema and a member with
    // no `member_email_prefs` rows reads as subscribed to all four, so the
    // fallback here is the only thing between an unasked member and four
    // pre-ticked consent boxes on the one screen that exists to ask them.
    const FRONTMATTER = SRC.split("---")[1] ?? "";
    expect(FRONTMATTER, "an absent marketing record must read as no, never as yes").toMatch(/optIn\s*=\s*marketing\?\.optIn\s*\?\?\s*false/);
  });

  it("🛑 offers no master switch of its own — the answer is derived from the boxes", () => {
    // A master switch under the four categories would ask, after somebody had
    // worked down the list deciding each one, whether they wanted any of them at
    // all. Ticking nothing is a perfectly clear "none", so the master switch is
    // derived in the route. Adding a switch here to "fix" the gate above would
    // bring back both problems at once.
    expect(MARKUP, "no marketing master control belongs on this step").not.toMatch(/name="(marketing|optIn|marketing_opt_in)"/);
    // The marker field is what makes a refusal recordable, and is NOT a switch:
    // it is always sent, and its absence is what the route reads as "not asked".
    expect(MARKUP).toMatch(/name="prefsSubmitted"/);
  });
});

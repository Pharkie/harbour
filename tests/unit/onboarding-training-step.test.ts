import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * THE STILL-TRAINING STEP OFFERS ONLY WHAT IT CAN TAKE.
 *
 * 🛑 THE INTERFACE PREVENTS AN INVALID CHOICE, rather than letting the member
 * save and then showing them a big red message about what they need to do.
 * Three places on this step where that matters:
 *
 *  1. "No, I've finished" with no destination chosen posts an answer the server
 *     refuses (`?error=pick-tier`). The script sets `required` on the
 *     destination radios while they show, so the browser says so first.
 *  2. The destination question is shown and hidden by a script, and a `required`
 *     control inside a `hidden` fieldset makes Chrome refuse to submit the WHOLE
 *     form while it hunts for something it cannot focus. So the attribute moves
 *     WITH the visibility, in the same function, or the cure is worse than the
 *     disease.
 *  3. No message tells the member to "skip" a control the step does not have.
 *
 * 🛑 THESE ARE SOURCE ASSERTIONS, AND THAT IS DELIBERATE. `tsc` does not parse
 * .astro, a shoot photographs resting pages, and the specs assert only that a
 * disclosure toggles — so the states behind a radio press are invisible to
 * everything else in the repo (docs/next.md, "opened states are unshootable").
 */
const SRC = readFileSync(new URL("../../src/components/site/onboarding/StepTraining.astro", import.meta.url), "utf8");

/** The template half. The frontmatter is TypeScript and may mention anything. */
const BODY = SRC.split("---").slice(2).join("---");
/** …with the explanatory comments removed, so a comment cannot satisfy a test. */
const MARKUP = BODY.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
/** The client script, which owns the two attributes that must move together. */
const SCRIPT = SRC.slice(SRC.indexOf("<script>"));

describe("A7 · the still-training step cannot offer an invalid answer", () => {
  it("🛑 sets AND clears `required` on the destination radios in the same function", () => {
    // Both halves, in the one `sync`. Setting it without clearing it is the
    // unfocusable-control defect; clearing it without setting it lets a finished
    // member post no destination.
    const sync = SCRIPT.slice(SCRIPT.indexOf("const sync"), SCRIPT.indexOf("radios.forEach"));
    expect(sync, "sync must own `hidden`").toMatch(/\.hidden\s*=/);
    expect(sync, "…and `required`, or the two can drift apart").toMatch(/\.required\s*=/);
  });

  it("🛑 does NOT put a static `required` on the destination radios", () => {
    // Server-rendered, it would block "Yes, I'm still in training" outright for
    // anybody with scripting off — who has no `sync` to clear it — and would sit
    // inside a hidden fieldset for everybody else.
    const destinations = MARKUP.slice(MARKUP.indexOf("data-next-tier"));
    const nextTierInput = destinations.slice(destinations.indexOf('name="next_tier"'));
    expect(nextTierInput.slice(0, nextTierInput.indexOf("/>"))).not.toMatch(/\brequired\b/);
  });

  it("🛑 offers “No, I've finished” only where there is somewhere to finish TO", () => {
    // `answerStudentCheck` refuses "finished" without a destination, and
    // `check.options` can be empty — every follow-on tier archived, or none
    // configured. Offered then, the radio is a control whose only outcome is a
    // banner.
    const finished = MARKUP.indexOf("No, I’ve finished");
    expect(finished, "the option must still exist").toBeGreaterThan(0);
    // The nearest guard above it is the options check, not the unconditional
    // fieldset.
    const before = MARKUP.slice(0, finished);
    expect(before.lastIndexOf("check.options.length > 0")).toBeGreaterThan(before.lastIndexOf("<fieldset"));
  });

  it("🛑 no message tells the member to “skip”, because there is no skip", () => {
    // The step has no Skip control, so a message naming one is advice to press
    // something that is not on the page.
    expect(MARKUP).not.toMatch(/\bskip\b/i);
  });

  it("names the office when there is nothing to move on to, rather than a dead end", () => {
    // In place of the radio, not a note under a control: the answer to a
    // question the page cannot take, carrying the address to take it to.
    expect(MARKUP).toMatch(/mailto:\$\{officeEmail\}/);
  });
});

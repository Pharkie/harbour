import { describe, expect, it } from "vitest";

import { IN_PERSON, ONLINE, PRACTICE_MODES, practiceModeFrom, practiceSettingsFrom, practiceSettingsFromMode, seesInPerson, SETTING_OPTIONS } from "../../src/lib/member-options.js";
import { onboardingStepsFor, type OnboardingStepKey } from "../../src/lib/onboarding-steps.js";

/**
 * WHERE YOU SEE CLIENTS — one question, three answers, and the step one of them
 * decides the existence of.
 *
 * The shapes this must not take are listed above `PRACTICE_MODES` in
 * lib/member-options.ts. The rule asserted here is that nobody can answer
 * "nowhere": a therapist who sees nobody is invisible to every filter. The
 * radio group settles it by construction rather than by refusal — there is no
 * value meaning "nowhere" for anything to store.
 *
 * 🛑 THE ROUND TRIP IS THE POINT. `members.settings` is the array the
 * directory facet and the public listing read, so what can break is the
 * mapping between the answer on screen and what is stored. A one-way test
 * would pass while the control showed the wrong answer back to the member who
 * gave it.
 */

describe("the three answers", () => {
  it.each([[[IN_PERSON]], [[ONLINE]], [[IN_PERSON, ONLINE]]])("%s survives a round trip through the stored array", (stored) => {
    expect(practiceSettingsFrom(stored)).toEqual(stored);
    expect(practiceSettingsFromMode(practiceModeFrom(stored))).toEqual(stored);
  });

  it("stores the vocabulary the directory facet already reads, and nothing else", () => {
    for (const mode of PRACTICE_MODES) {
      for (const setting of mode.settings) {
        expect(SETTING_OPTIONS, `${mode.value} stores a value no facet offers`).toContain(setting);
      }
    }
  });

  it("offers an answer for every combination the stored array can hold", () => {
    // 🛑 THIS IS WHAT MAKES `practiceModeFrom`'s FALL-BACK UNREACHABLE. It
    // answers "both" for anything it cannot match, which would silently show a
    // member the wrong answer if a fourth setting were ever added to
    // SETTING_OPTIONS without an answer to carry it.
    const combos = [[IN_PERSON], [ONLINE], [IN_PERSON, ONLINE]];
    for (const combo of combos) {
      const mode = PRACTICE_MODES.find((m) => m.settings.length === combo.length && m.settings.every((s) => combo.includes(s)));
      expect(mode, `nothing answers ${combo.join(" + ")}`).toBeDefined();
    }
    expect(combos.length).toBe(2 ** SETTING_OPTIONS.length - 1);
  });

  it("reads a member who has never been asked as BOTH, not as neither", () => {
    // 202 of the 203 listed members on production have an empty `settings`.
    // Reading that as "sees nobody" would be the one answer that is never true.
    expect(practiceSettingsFrom([])).toEqual(SETTING_OPTIONS);
    expect(practiceSettingsFrom(null)).toEqual(SETTING_OPTIONS);
    expect(practiceSettingsFrom(undefined)).toEqual(SETTING_OPTIONS);
    expect(practiceModeFrom([])).toBe("both");
    expect(practiceModeFrom(null)).toBe("both");
    expect(seesInPerson([])).toBe(true);
  });

  it("seesInPerson is false only for the online-only answer", () => {
    expect(seesInPerson([ONLINE])).toBe(false);
    expect(seesInPerson([IN_PERSON])).toBe(true);
    expect(seesInPerson([IN_PERSON, ONLINE])).toBe(true);
  });
});

describe("🛑 seeing clients nowhere is not an answer the control can give", () => {
  it("has no option that stores an empty array", () => {
    // The zero state is not refused — it is absent. Every answer on the screen
    // puts at least one setting on the record.
    for (const mode of PRACTICE_MODES) {
      expect(mode.settings.length, `${mode.value} stores nothing`).toBeGreaterThan(0);
    }
  });

  it("🛑 answers null for a value we do not offer, so the route refuses rather than storing it", () => {
    // Unreachable from a drawn form, with or without scripting: a radio group
    // posts one of its own values. Reachable by a hand-made POST, which is why
    // this exists and why it is null rather than a guess at what they meant.
    expect(practiceSettingsFromMode("")).toBeNull();
    expect(practiceSettingsFromMode("telepathy")).toBeNull();
    expect(practiceSettingsFromMode(null)).toBeNull();
    expect(practiceSettingsFromMode(undefined)).toBeNull();
  });

  it("names the answers as answers, not as a combination of the other two", () => {
    // 🛑 "Both" names a combination rather than an answer, so the reader has to
    // assemble the meaning from the two options above it. This list must never
    // go back to it.
    expect(PRACTICE_MODES.map((m) => m.label)).toEqual(["In person only", "Online only", "In person and online"]);
  });
});

describe("🛑 'Where you see clients in person' leaves the rail for a member who works online", () => {
  const keys = (shape: Parameters<typeof onboardingStepsFor>[0]): OnboardingStepKey[] => onboardingStepsFor(shape).map((s) => s.key);

  it("is present when they see clients in person", () => {
    expect(keys({ mode: "renew", listed: true, seesInPerson: true })).toContain("listing-where");
  });

  it("is ABSENT — not greyed, not skippable — when they do not", () => {
    const online = keys({ mode: "renew", listed: true, seesInPerson: false });
    expect(online).not.toContain("listing-where");
    // And nothing else goes with it: the listing they are still in still needs
    // its own page.
    expect(online).toContain("listing-about");
  });

  it("defaults to present, so a caller that has not looked it up drops nothing", () => {
    expect(keys({ mode: "renew", listed: true })).toContain("listing-where");
  });

  it("the rail's numbering closes up rather than leaving a hole", () => {
    // The step is gone, so group 4 has one page fewer — and a member who says
    // no to the listing entirely loses the whole group, as it always did.
    const online = keys({ mode: "renew", listed: true, seesInPerson: false });
    const inPerson = keys({ mode: "renew", listed: true, seesInPerson: true });
    expect(inPerson.length - online.length).toBe(1);
  });
});

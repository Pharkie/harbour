import { describe, expect, it } from "vitest";

import { anonymityOptions, average, recommendScore, resolveAnonymity } from "../../src/lib/event-feedback.js";
import { answerFor, normaliseQuestion } from "../../src/lib/forms.js";

describe("the recommend score", () => {
  it("is the share of 9s and 10s less the share of 0 to 6, as a whole number", () => {
    expect(recommendScore([10, 9, 8, 7, 6])).toBe(20);
    expect(recommendScore([0, 1, 2])).toBe(-100);
    expect(recommendScore([9, 10])).toBe(100);
    expect(recommendScore([7, 8])).toBe(0);
    expect(recommendScore([])).toBeNull();
  });
  it("averages to one decimal place", () => {
    expect(average([4, 5, 5])).toBe(4.7);
    expect(average([])).toBeNull();
  });
});

describe("who may choose what", () => {
  it("offers only the event's setting and more private ones", () => {
    expect(anonymityOptions("named", true)).toEqual(["named", "hidden", "anonymous"]);
    expect(anonymityOptions("hidden", true)).toEqual(["hidden", "anonymous"]);
    expect(anonymityOptions("hidden", false)).toEqual(["hidden"]);
  });
  it("never stores an answer less private than the event's setting", () => {
    expect(resolveAnonymity("hidden", true, "named")).toBe("hidden");
    expect(resolveAnonymity("hidden", true, "anonymous")).toBe("anonymous");
    expect(resolveAnonymity("named", false, "anonymous")).toBe("named");
    expect(resolveAnonymity("anonymous", true, "nonsense")).toBe("anonymous");
  });
});

describe("a rating question", () => {
  const q = (max: 5 | 10) => ({ id: "q", kind: "rating" as const, label: "How was it?", required: true, position: 0, choices: [], fileTypes: null, maxFiles: null, ratingMax: max, perSession: false });
  it("takes a mark on its own scale only", () => {
    expect(answerFor(q(5), "5")).toEqual({ ok: true, value: { rating: 5, max: 5 } });
    expect(answerFor(q(5), "0").ok).toBe(false);
    expect(answerFor(q(10), "0")).toEqual({ ok: true, value: { rating: 0, max: 10 } });
    expect(answerFor(q(10), "11").ok).toBe(false);
    expect(answerFor(q(10), "").ok).toBe(false);
  });
  it("is written with a scale of 5 or 10", () => {
    expect(normaliseQuestion({ kind: "rating", label: "How was it?", ratingMax: 10 })).toMatchObject({ ok: true, value: { ratingMax: 10 } });
    expect(normaliseQuestion({ kind: "rating", label: "How was it?", ratingMax: 7 }).ok).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import {
  answerFor,
  answerText,
  FILE_MAX_BYTES,
  fileLimitNote,
  kindLocked,
  normaliseQuestion,
  removalFor,
  requirementMark,
  snapshotAnswer,
  validateAnswers,
  type FormQuestion,
  type QuestionInput,
} from "../../src/lib/forms";
import { DOCUMENT_MAX_BYTES } from "../../src/lib/site-blocks";

/**
 * THE FORM BUILDER'S ANSWER MODEL (docs/conference-proposals.md). What these
 * hold down is the promise that lets the organisers edit a form people have
 * already answered: nothing they do to a question changes, orphans or loses an
 * answer somebody gave.
 */

const q = (over: Partial<FormQuestion> = {}): FormQuestion => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "short_text",
  label: "Title of your presentation",
  required: false,
  position: 0,
  choices: [],
  fileTypes: null,
  maxFiles: null,
  ratingMax: null,
  perSession: false,
  ...over,
});

const format = (): FormQuestion =>
  q({
    id: "22222222-2222-4222-8222-222222222222",
    kind: "one_choice",
    label: "Ideal format",
    position: 3,
    choices: [
      { id: "aaaa1111", label: "Poster" },
      { id: "bbbb2222", label: "30 minutes" },
      { id: "cccc3333", label: "90 minutes" },
    ],
  });

describe("removing a question", () => {
  it("deletes a question nobody has answered", () => {
    expect(removalFor(0)).toBe("delete");
  });

  it("archives a question with even one answer, so the answer keeps its question", () => {
    expect(removalFor(1)).toBe("archive");
    expect(removalFor(40)).toBe("archive");
  });
});

describe("changing a question after people have answered it", () => {
  it("refuses a new kind once there are answers", () => {
    expect(kindLocked(1)).toBe(true);
    const r = normaliseQuestion({ kind: "long_text", label: "Ideal format" }, { current: { kind: "one_choice" }, answerCount: 3 });
    expect(r.ok).toBe(false);
  });

  it("allows a new kind while nobody has answered", () => {
    const r = normaliseQuestion({ kind: "long_text", label: "Ideal format" }, { current: { kind: "one_choice" }, answerCount: 0 });
    expect(r.ok).toBe(true);
  });

  it("allows the wording, the options and required to change with answers", () => {
    const r = normaliseQuestion(
      { kind: "one_choice", label: "Preferred format", required: true, choices: [{ id: "aaaa1111", label: "A poster" }, { label: "45 minutes" }] },
      { current: { kind: "one_choice" }, answerCount: 12 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.label).toBe("Preferred format");
    expect(r.value.required).toBe(true);
  });

  it("keeps an option's id when it is renamed, and gives a new option a new one", () => {
    const r = normaliseQuestion({ kind: "one_choice", label: "Ideal format", choices: [{ id: "aaaa1111", label: "A poster" }, { label: "45 minutes" }] });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.choices[0]).toEqual({ id: "aaaa1111", label: "A poster" });
    expect(r.value.choices[1]!.id).toMatch(/^[a-z0-9]{4,24}$/);
    expect(r.value.choices[1]!.id).not.toBe("aaaa1111");
  });

  it("an old answer reads the same after its question is reworded and its option removed", () => {
    const before = format();
    const given = answerFor(before, "cccc3333");
    if (!given.ok || !given.value) throw new Error("the answer should be accepted");
    const stored = snapshotAnswer(before, given.value);

    // The organisers reword the question and take the 90-minute slot away.
    const after = normaliseQuestion(
      { kind: "one_choice", label: "Which format suits you?", choices: before.choices.filter((c) => c.id !== "cccc3333") },
      { current: before, answerCount: 1 },
    );
    expect(after.ok).toBe(true);
    before.label = "Which format suits you?";
    before.choices = before.choices.filter((c) => c.id !== "cccc3333");

    expect(stored.label).toBe("Ideal format");
    expect(stored.position).toBe(3);
    expect(stored.value).toEqual({ choices: [{ id: "cccc3333", label: "90 minutes" }] });
    expect(answerText(stored.value)).toBe("90 minutes");
  });

  it("a snapshot is a copy: changing the question object afterwards does not reach it", () => {
    const question = format();
    const r = answerFor(question, "aaaa1111");
    if (!r.ok || !r.value) throw new Error("the answer should be accepted");
    const stored = snapshotAnswer(question, r.value);
    question.choices[0]!.label = "Renamed";
    expect(stored.value).toEqual({ choices: [{ id: "aaaa1111", label: "Poster" }] });
  });
});

describe("writing a question", () => {
  it("needs the question itself", () => {
    expect(normaliseQuestion({ kind: "short_text", label: "   " }).ok).toBe(false);
  });

  it("needs two options for a choice, ignoring blank ones", () => {
    expect(normaliseQuestion({ kind: "one_choice", label: "Format", choices: [{ label: "Poster" }, { label: " " }] }).ok).toBe(false);
    expect(normaliseQuestion({ kind: "several_choices", label: "Format", choices: [{ label: "Poster" }, { label: "Talk" }] }).ok).toBe(true);
  });

  it("refuses the same option twice", () => {
    expect(normaliseQuestion({ kind: "one_choice", label: "Format", choices: [{ label: "Poster" }, { label: "poster" }] }).ok).toBe(false);
  });

  it("drops options and file limits from kinds that have none", () => {
    const r = normaliseQuestion({ kind: "yes_no", label: "Consent", choices: [{ label: "A" }, { label: "B" }], fileTypes: ["pdf"], maxFiles: 3 });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.choices).toEqual([]);
    expect(r.value.fileTypes).toBeNull();
    expect(r.value.maxFiles).toBeNull();
  });

  it("keeps a file question's limits inside their bounds, and writes them into the label", () => {
    expect(normaliseQuestion({ kind: "file", label: "Photo", fileTypes: [], maxFiles: 1 }).ok).toBe(false);
    expect(normaliseQuestion({ kind: "file", label: "Photo", fileTypes: ["image"], maxFiles: 9 }).ok).toBe(false);
    const r = normaliseQuestion({ kind: "file", label: "Photo", fileTypes: ["image", "pdf"], maxFiles: 1 });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.fileTypes).toEqual(["pdf", "image"]);
    expect(fileLimitNote(r.value)).toBe("PDF or image, up to 30 MB");
    expect(fileLimitNote({ fileTypes: ["pdf", "word", "image"], maxFiles: 3 })).toBe("up to 3 files, PDF, Word or image, 30 MB each");
  });

  it("gives every file question the Files screen's document limit, not a size of its own", () => {
    expect(FILE_MAX_BYTES).toBe(DOCUMENT_MAX_BYTES);
    const r = normaliseQuestion({ kind: "file", label: "Slides", fileTypes: ["pdf"], maxFiles: 1, maxFileMb: 5 } as QuestionInput);
    if (!r.ok) throw new Error(r.error);
    expect(r.value).not.toHaveProperty("maxFileMb");
  });
});

describe("answering", () => {
  it("refuses a blank required answer and allows a blank optional one", () => {
    expect(answerFor(q({ required: true }), "  ").ok).toBe(false);
    expect(answerFor(q(), "")).toEqual({ ok: true, value: null });
  });

  it("refuses an option that is not on the question", () => {
    expect(answerFor(format(), "zzzz9999").ok).toBe(false);
  });

  it("keeps several choices in the question's order, with their labels", () => {
    const several = { ...format(), kind: "several_choices" as const };
    expect(answerFor(several, ["cccc3333", "aaaa1111"])).toEqual({
      ok: true,
      value: { choices: [{ id: "aaaa1111", label: "Poster" }, { id: "cccc3333", label: "90 minutes" }] },
    });
  });

  it("reads yes or no from a posted form as well as from a boolean", () => {
    const consent = q({ kind: "yes_no", label: "Media consent", required: true });
    expect(answerFor(consent, "yes")).toEqual({ ok: true, value: { yes: true } });
    expect(answerFor(consent, false)).toEqual({ ok: true, value: { yes: false } });
    expect(answerFor(consent, undefined).ok).toBe(false);
  });

  it("holds a file answer to the question's count and types, and to Harbour's one size limit", () => {
    const upload = q({ kind: "file", label: "Supporting document", fileTypes: ["pdf"], maxFiles: 1 });
    const pdf = { key: "k1", name: "abstract.pdf", bytes: 1000, type: "application/pdf" };
    expect(answerFor(upload, [pdf])).toEqual({ ok: true, value: { files: [pdf] } });
    expect(answerFor(upload, [pdf, { ...pdf, key: "k2" }]).ok).toBe(false);
    expect(answerFor(upload, [{ ...pdf, bytes: FILE_MAX_BYTES }]).ok).toBe(true);
    expect(answerFor(upload, [{ ...pdf, bytes: FILE_MAX_BYTES + 1 }])).toEqual({ ok: false, error: "Each file must be 30 MB or less." });
    expect(answerFor(upload, [{ ...pdf, type: "image/png" }]).ok).toBe(false);
  });

  it("validates a whole form: one error per question, a snapshot per answer, and ignores keys it does not ask", () => {
    const title = q({ required: true });
    const fmt = format();
    const r = validateAnswers([title, fmt], { [fmt.id]: "bbbb2222", "not-a-question": "hello" });
    expect(Object.keys(r.errors)).toEqual([title.id]);
    expect(r.snapshots).toEqual([{ questionId: fmt.id, position: 3, label: "Ideal format", kind: "one_choice", value: { choices: [{ id: "bbbb2222", label: "30 minutes" }] } }]);
  });
});

describe("which questions a form marks", () => {
  const req = (n: number) => Array.from({ length: n }, () => ({ required: true }));
  const opt = (n: number) => Array.from({ length: n }, () => ({ required: false }));

  it("marks the optional ones once most of the form is required (the seeded call: 14 of 19)", () => {
    expect(requirementMark([...req(14), ...opt(5)])).toBe("optional");
    expect(requirementMark([...req(3), ...opt(2)])).toBe("optional");
  });

  it("marks the required ones while they are half the form or fewer", () => {
    expect(requirementMark([...req(2), ...opt(2)])).toBe("required");
    expect(requirementMark([...req(1), ...opt(5)])).toBe("required");
    expect(requirementMark([])).toBe("required");
  });
});

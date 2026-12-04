import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * THE FORM BUILDER'S STORAGE (docs/conference-proposals.md). The unit tests hold
 * the rules; these hold that the database keeps them: a submission reads the
 * same after its questions are edited, reordered or removed, a question with
 * answers cannot be deleted even by a direct DELETE, and the builder is Events
 * staff's and nobody else's.
 */
describe.skipIf(!hasDb)("forms (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let forms: typeof import("../../src/services/forms.js");
  let proposals: typeof import("../../src/services/event-proposals.js");
  let events: typeof import("../../src/services/events.js");
  let drizzle: typeof import("drizzle-orm");

  const admin = { id: "00000000-0000-0000-0000-0000000000f2", role: "events_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    forms = await import("../../src/services/forms.js");
    proposals = await import("../../src/services/event-proposals.js");
    events = await import("../../src/services/events.js");
    drizzle = await import("drizzle-orm");
  });

  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "forms-admin@example.com", firstName: "Ben", lastName: "Organiser" });
  });

  /** A conference with its call's form and three questions. */
  async function arrange() {
    const event = await events.createEvent(admin, { title: "Annual Conference 2026" });
    const { formId } = await proposals.ensureEventProposalForm(admin, event.id);
    await forms.addQuestion(admin, formId, { kind: "short_text", label: "Where can we tag you on social media?" });
    await forms.addQuestion(admin, formId, {
      kind: "one_choice",
      label: "Ideal format",
      required: true,
      choices: [{ label: "Poster" }, { label: "45 minutes" }, { label: "90 minutes" }],
    });
    const f = await forms.addQuestion(admin, formId, { kind: "yes_no", label: "Do you consent to being filmed?", required: true });
    const [social, format, consent] = f.questions;
    return { eventId: event.id, formId, social: social!, format: format!, consent: consent! };
  }

  const pick = (q: { choices: { id: string; label: string }[] }, label: string) => q.choices.find((c) => c.label === label)!.id;

  it("makes an event's form once, however many first questions arrive at once", async () => {
    const event = await events.createEvent(admin, { title: "Conference" });
    expect(await proposals.getEventProposalForm(admin, event.id)).toEqual({ formId: null });
    const made = await Promise.all([1, 2, 3].map(() => proposals.ensureEventProposalForm(admin, event.id)));
    expect(new Set(made.map((m) => m.formId)).size).toBe(1);
    expect(await proposals.getEventProposalForm(admin, event.id)).toEqual({ formId: made[0]!.formId });
  });

  it("stores answers with the question as it was asked, and a later edit leaves them alone", async () => {
    const { formId, social, format, consent } = await arrange();
    const r = await forms.saveSubmission(formId, { [social.id]: "@ruth", [format.id]: pick(format, "90 minutes"), [consent.id]: "yes" });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));

    // The organisers reword the format question and drop the 90-minute slot.
    await forms.updateQuestion(admin, formId, format.id, {
      kind: "one_choice",
      label: "Preferred length",
      required: true,
      choices: format.choices.filter((c) => c.label !== "90 minutes"),
    });

    const answers = await forms.readSubmission(r.submissionId);
    expect(answers.map((a) => a.label)).toEqual(["Where can we tag you on social media?", "Ideal format", "Do you consent to being filmed?"]);
    expect(answers[1]!.value).toEqual({ choices: [{ id: pick(format, "90 minutes"), label: "90 minutes" }] });
    expect(answers[2]!.value).toEqual({ yes: true });
  });

  it("refuses a missing required answer and stores nothing", async () => {
    const { formId, social } = await arrange();
    const r = await forms.saveSubmission(formId, { [social.id]: "@ruth" });
    expect(r.ok).toBe(false);
    const [n] = await db.select({ n: drizzle.count() }).from(schema.formSubmissions);
    expect(Number(n!.n)).toBe(0);
  });

  it("archives a question that has answers, keeps the answers, and deletes one that has none", async () => {
    const { formId, social, format, consent } = await arrange();
    const r = await forms.saveSubmission(formId, { [format.id]: pick(format, "Poster"), [consent.id]: false });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));

    const unanswered = await forms.removeQuestion(admin, formId, social.id);
    expect(unanswered.removed).toBe("deleted");
    const answered = await forms.removeQuestion(admin, formId, format.id);
    expect(answered).toMatchObject({ removed: "archived", answers: 1 });

    // Off the form, for the builder and for anybody answering from now on…
    expect(answered.form.questions.map((q) => q.label)).toEqual(["Do you consent to being filmed?"]);
    expect((await forms.activeQuestions(formId)).map((q) => q.id)).toEqual([consent.id]);
    // …and still on the proposal that answered it, under the label it was given.
    expect((await forms.readSubmission(r.submissionId)).map((a) => a.label)).toEqual(["Ideal format", "Do you consent to being filmed?"]);
    const rows = await db.select().from(schema.formQuestions).where(drizzle.eq(schema.formQuestions.id, social.id));
    expect(rows).toEqual([]);
  });

  it("the database refuses to delete a question under an answer, whatever the service does", async () => {
    const { formId, format, consent } = await arrange();
    const r = await forms.saveSubmission(formId, { [format.id]: pick(format, "Poster"), [consent.id]: true });
    expect(r.ok).toBe(true);
    await expect(db.delete(schema.formQuestions).where(drizzle.eq(schema.formQuestions.id, format.id))).rejects.toThrow();
  });

  it("will not change the kind of a question people have answered", async () => {
    const { formId, format, consent } = await arrange();
    await forms.saveSubmission(formId, { [format.id]: pick(format, "Poster"), [consent.id]: true });
    await expect(forms.updateQuestion(admin, formId, format.id, { kind: "long_text", label: "Ideal format" })).rejects.toThrow(/kind/);
    // The label can change; the kind stays.
    const f = await forms.updateQuestion(admin, formId, format.id, { kind: "one_choice", label: "Format", choices: format.choices });
    expect(f.questions.find((q) => q.id === format.id)).toMatchObject({ kind: "one_choice", label: "Format", answerCount: 1 });
  });

  it("reorders by the whole list, and refuses a list that leaves a question out", async () => {
    const { formId, social, format, consent } = await arrange();
    const f = await forms.reorderQuestions(admin, formId, [consent.id, social.id, format.id]);
    expect(f.questions.map((q) => q.id)).toEqual([consent.id, social.id, format.id]);
    await expect(forms.reorderQuestions(admin, formId, [consent.id, social.id])).rejects.toThrow(/missing/);
  });

  it("an edited submission replaces its answers to current questions and keeps its answer to a removed one", async () => {
    const { formId, social, format, consent } = await arrange();
    const first = await forms.saveSubmission(formId, { [social.id]: "@ruth", [format.id]: pick(format, "Poster"), [consent.id]: true });
    if (!first.ok) throw new Error(JSON.stringify(first.errors));
    await forms.removeQuestion(admin, formId, social.id);

    const again = await forms.saveSubmission(formId, { [format.id]: pick(format, "45 minutes"), [consent.id]: false }, { submissionId: first.submissionId });
    expect(again).toEqual({ ok: true, submissionId: first.submissionId });
    const answers = await forms.readSubmission(first.submissionId);
    expect(answers.map((a) => [a.label, a.value])).toEqual([
      ["Where can we tag you on social media?", { text: "@ruth" }],
      ["Ideal format", { choices: [{ id: pick(format, "45 minutes"), label: "45 minutes" }] }],
      ["Do you consent to being filmed?", { yes: false }],
    ]);
  });

  it("a duplicated conference gets its own copy of the questions, and deleting an event takes an unanswered form with it", async () => {
    const { eventId, formId, format, consent } = await arrange();
    const copy = await events.duplicateEvent(admin, eventId);
    const { formId: copiedId } = await proposals.getEventProposalForm(admin, copy!.id);
    expect(copiedId).not.toBeNull();
    expect(copiedId).not.toBe(formId);
    const copied = await forms.getFormForBuilder(admin, copiedId!);
    expect(copied.questions.map((q) => [q.label, q.answerCount])).toEqual([
      ["Where can we tag you on social media?", 0],
      ["Ideal format", 0],
      ["Do you consent to being filmed?", 0],
    ]);

    // Editing next year's form leaves this year's alone.
    await forms.updateQuestion(admin, copiedId!, copied.questions[1]!.id, { kind: "one_choice", label: "Length", choices: copied.questions[1]!.choices });
    expect((await forms.getFormForBuilder(admin, formId)).questions[1]!.label).toBe("Ideal format");

    // The copy was never answered: deleting its event removes its form.
    expect(await events.deleteEvent(admin, copy!.id)).toEqual({ ok: true });
    expect(await db.select().from(schema.forms).where(drizzle.eq(schema.forms.id, copiedId!))).toEqual([]);

    // This year's was answered: its form outlives the event.
    await forms.saveSubmission(formId, { [format.id]: pick(format, "Poster"), [consent.id]: true });
    expect(await events.deleteEvent(admin, eventId)).toEqual({ ok: true });
    expect(await db.select({ id: schema.forms.id }).from(schema.forms).where(drizzle.eq(schema.forms.id, formId))).toHaveLength(1);
  });
});

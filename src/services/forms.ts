import { and, asc, count, eq, inArray, isNull, max } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventFeedback, events, formAnswers, formQuestions, forms, formSubmissions } from "../db/schema/index.js";
import { roleCan, SECTIONS, type Section } from "../lib/capabilities.js";
import {
  isRatingMax,
  normaliseQuestion,
  removalFor,
  validateAnswers,
  type AnswerSnapshot,
  type BuilderForm,
  type FileType,
  type FormQuestion,
  type QuestionInput,
  type RawAnswer,
} from "../lib/forms.js";
import { UUID_RE } from "../lib/ids.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertEventsChange } from "./event-access.js";

// THE FORM BUILDER'S STORAGE — a general form, its ordered questions, and the
// answers people give (docs/conference-proposals.md). The rules are pure and
// live in lib/forms.ts; this file applies them to the database.
//
// Two halves, gated differently on purpose:
//
//  * BUILDING a form (the admin editor) goes through `assertSection` on the
//    section the form belongs to, so a form is edited by the staff who own
//    what it is for. The conference's is an Events form.
//  * ANSWERING one (`saveSubmission`, `readSubmission`) takes no actor. The
//    host decides who may answer and read (the call is open, the reader is a
//    reviewer) and calls these once it has; a form alone cannot know.

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];


const isSection = (s: string): s is Section => (SECTIONS as readonly string[]).includes(s);

function toQuestion(r: typeof formQuestions.$inferSelect): FormQuestion {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    required: r.required,
    position: r.position,
    choices: r.choices ?? [],
    fileTypes: (r.fileTypes as FileType[] | null) ?? null,
    maxFiles: r.maxFiles,
    ratingMax: isRatingMax(r.ratingMax) ? r.ratingMax : null,
    perSession: r.perSession,
  };
}

/** The form, gated on its own section. Unknown ids are not_found whatever the actor. */
async function gatedForm(actor: Actor, formId: string, level: "read" | "write") {
  if (!UUID_RE.test(formId)) throw new ServiceError("not_found", "No such form.");
  const [f] = await db.select().from(forms).where(eq(forms.id, formId)).limit(1);
  if (!f) throw new ServiceError("not_found", "No such form.");
  // A section string the capability table does not know fails closed.
  if (!isSection(f.section)) throw new ServiceError("forbidden", "You don't have access to this area");
  await assertFormSection(actor, f.id, f.section, level);
  return f;
}

/**
 * The section gate, except where a role reaches only PART of the section: a
 * Conference organiser holds Events on conferences alone, so an Events form is
 * theirs only when the event it belongs to is one (services/event-access.ts):
 * its call for proposals, or its feedback form.
 * An Events form no event holds stays Events staff's.
 */
async function assertFormSection(actor: Actor, formId: string, section: Section, level: "read" | "write"): Promise<void> {
  if (section !== "events" || roleCan(actor, "events", level)) return assertSection(actor, section, level);
  const [owner] = await db.select({ id: events.id }).from(events).where(eq(events.proposalsFormId, formId)).limit(1);
  const [feedbackOwner] = owner ? [] : await db.select({ id: eventFeedback.eventId }).from(eventFeedback).where(eq(eventFeedback.formId, formId)).limit(1);
  const eventId = owner?.id ?? feedbackOwner?.id;
  if (!eventId) return assertSection(actor, section, level);
  await assertEventAccess(actor, eventId, level);
}

/** Make an empty form owned by `section`. Hosts call this; nothing routes to it directly. */
export async function createForm(actor: Actor, input: { title: string; section: Section }, tx: Tx | typeof db = db): Promise<{ id: string }> {
  // An Events form is made for an event its host has already asked about, so
  // the Events change gate is enough here (Edit, or the Conference organiser's
  // scope); the form holds nothing until it is linked.
  if (input.section === "events") assertEventsChange(actor);
  else assertSection(actor, input.section, "write");
  const title = input.title.trim();
  if (!title) throw new ServiceError("invalid", "A form needs a title.");
  const [row] = await tx.insert(forms).values({ title, section: input.section }).returning({ id: forms.id });
  return { id: row!.id };
}

/** The questions a person is asked today, in order. For the public form. */
export async function activeQuestions(formId: string): Promise<FormQuestion[]> {
  const rows = await db
    .select()
    .from(formQuestions)
    .where(and(eq(formQuestions.formId, formId), isNull(formQuestions.archivedAt)))
    .orderBy(asc(formQuestions.position), asc(formQuestions.createdAt));
  return rows.map(toQuestion);
}

/** The form as the builder shows it: current questions with their answer counts. */
export async function getFormForBuilder(actor: Actor, formId: string): Promise<BuilderForm> {
  const f = await gatedForm(actor, formId, "read");
  return builderView(f);
}

async function builderView(f: typeof forms.$inferSelect): Promise<BuilderForm> {
  const questions = await activeQuestions(f.id);
  const counts = questions.length
    ? await db
        .select({ questionId: formAnswers.questionId, n: count() })
        .from(formAnswers)
        .where(
          inArray(
            formAnswers.questionId,
            questions.map((q) => q.id),
          ),
        )
        .groupBy(formAnswers.questionId)
    : [];
  const byId = new Map(counts.map((c) => [c.questionId, Number(c.n)]));
  const [subs] = await db.select({ n: count() }).from(formSubmissions).where(eq(formSubmissions.formId, f.id));
  return {
    id: f.id,
    title: f.title,
    questions: questions.map((q) => ({ ...q, answerCount: byId.get(q.id) ?? 0 })),
    submissionCount: Number(subs?.n ?? 0),
  };
}

async function answerCount(questionId: string): Promise<number> {
  const [r] = await db.select({ n: count() }).from(formAnswers).where(eq(formAnswers.questionId, questionId));
  return Number(r?.n ?? 0);
}

async function liveQuestion(formId: string, questionId: string) {
  if (!UUID_RE.test(questionId)) throw new ServiceError("not_found", "No such question.");
  const [q] = await db
    .select()
    .from(formQuestions)
    .where(and(eq(formQuestions.id, questionId), eq(formQuestions.formId, formId), isNull(formQuestions.archivedAt)))
    .limit(1);
  if (!q) throw new ServiceError("not_found", "No such question.");
  return q;
}

/** Add a question at the end of the form. */
export async function addQuestion(actor: Actor, formId: string, input: QuestionInput): Promise<BuilderForm & { added: string }> {
  const f = await gatedForm(actor, formId, "write");
  const r = normaliseQuestion(input);
  if (!r.ok) throw new ServiceError("invalid", r.error);
  const [last] = await db
    .select({ p: max(formQuestions.position) })
    .from(formQuestions)
    .where(and(eq(formQuestions.formId, formId), isNull(formQuestions.archivedAt)));
  const [row] = await db
    .insert(formQuestions)
    .values({ formId, ...r.value, position: (last?.p ?? -1) + 1 })
    .returning({ id: formQuestions.id });
  await touch(formId);
  return { ...(await builderView(f)), added: row!.id };
}

/**
 * Change a question. The label, whether it is required, its options and its
 * file limits can all change after people have answered; the answers keep the
 * snapshot they were given. Its kind cannot (lib/forms.ts, `kindLocked`).
 */
export async function updateQuestion(actor: Actor, formId: string, questionId: string, input: QuestionInput): Promise<BuilderForm> {
  const f = await gatedForm(actor, formId, "write");
  const q = await liveQuestion(formId, questionId);
  const r = normaliseQuestion(input, { current: q, answerCount: await answerCount(questionId) });
  if (!r.ok) throw new ServiceError("invalid", r.error);
  await db
    .update(formQuestions)
    .set({ ...r.value, updatedAt: new Date() })
    .where(eq(formQuestions.id, questionId));
  await touch(formId);
  return builderView(f);
}

/**
 * Take a question off the form. With no answers it is deleted; with answers it
 * is archived, so every submission that answered it still reads the same.
 */
export async function removeQuestion(
  actor: Actor,
  formId: string,
  questionId: string,
): Promise<{ form: BuilderForm; removed: "deleted" | "archived"; answers: number }> {
  const f = await gatedForm(actor, formId, "write");
  await liveQuestion(formId, questionId);
  const answers = await answerCount(questionId);
  if (removalFor(answers) === "delete") {
    try {
      await db.delete(formQuestions).where(eq(formQuestions.id, questionId));
    } catch (err) {
      // 23503: somebody answered between the count and the delete. The RESTRICT
      // key refused it, which is the point of having one; archive instead.
      if ((err as { code?: string })?.code !== "23503") throw err;
      await archive(questionId);
      await touch(formId);
      return { form: await builderView(f), removed: "archived", answers: await answerCount(questionId) };
    }
    await touch(formId);
    return { form: await builderView(f), removed: "deleted", answers: 0 };
  }
  await archive(questionId);
  await touch(formId);
  return { form: await builderView(f), removed: "archived", answers };
}

const archive = (questionId: string) => db.update(formQuestions).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(formQuestions.id, questionId));

const touch = (formId: string) => db.update(forms).set({ updatedAt: new Date() }).where(eq(forms.id, formId));

/**
 * Put the questions in this order. The WHOLE order, every current question
 * once, as `ReorderableList` insists.
 */
export async function reorderQuestions(actor: Actor, formId: string, ids: string[]): Promise<BuilderForm> {
  const f = await gatedForm(actor, formId, "write");
  const current = await activeQuestions(formId);
  const wanted = new Set(ids);
  if (ids.length !== wanted.size) throw new ServiceError("invalid", "That order names a question twice.");
  if (wanted.size !== current.length || current.some((q) => !wanted.has(q.id))) {
    throw new ServiceError("invalid", "That order is missing a question. Send every question, in the order they should read.");
  }
  await db.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) {
      await tx.update(formQuestions).set({ position: i }).where(eq(formQuestions.id, id));
    }
  });
  await touch(formId);
  return builderView(f);
}

/**
 * A new form holding copies of another's current questions — how next year's
 * conference starts with this year's questions. Answers are not copied; the
 * copies are new questions nobody has answered.
 */
export async function copyForm(actor: Actor, fromFormId: string, title: string, tx: Tx | typeof db = db): Promise<{ id: string }> {
  const src = await gatedForm(actor, fromFormId, "read");
  if (!isSection(src.section)) throw new ServiceError("forbidden", "You don't have access to this area");
  const made = await createForm(actor, { title, section: src.section }, tx);
  const questions = await activeQuestions(fromFormId);
  if (questions.length) {
    await tx.insert(formQuestions).values(
      questions.map((q, i) => ({
        formId: made.id,
        kind: q.kind,
        label: q.label,
        required: q.required,
        position: i,
        choices: q.choices,
        fileTypes: q.fileTypes,
        maxFiles: q.maxFiles,
        ratingMax: q.ratingMax,
        perSession: q.perSession,
      })),
    );
  }
  return made;
}

/**
 * Delete a form nobody has answered. A form with submissions stays (its
 * submissions are somebody's record), so this answers false rather than throw.
 */
export async function deleteFormIfUnanswered(formId: string): Promise<boolean> {
  const [subs] = await db.select({ n: count() }).from(formSubmissions).where(eq(formSubmissions.formId, formId));
  if (Number(subs?.n ?? 0) > 0) return false;
  await db.delete(forms).where(eq(forms.id, formId));
  return true;
}

// ── Answering ────────────────────────────────────────────────────────────────

/**
 * Store somebody's answers to a form, checked against its current questions.
 *
 * With `submissionId`, the submission is EDITED: each current question's
 * answer is replaced (or removed, if now left blank), and an answer to a
 * question archived since is kept as it was — it is not asked any more, so
 * silence about it is not a withdrawal.
 *
 * 🛑 NO ACTOR. The host has already decided this person may answer (the call is
 * open, the submission is theirs) — see the note at the top of this file.
 */
export async function saveSubmission(
  formId: string,
  raw: Readonly<Record<string, RawAnswer>>,
  opts: { submissionId?: string; tx?: Tx; questions?: readonly FormQuestion[] } = {},
): Promise<{ ok: true; submissionId: string } | { ok: false; errors: Record<string, string> }> {
  // A host may answer part of its form in one submission (event feedback's
  // per-session questions go in a submission of their own, one per session).
  const questions = opts.questions ?? (await activeQuestions(formId));
  const { snapshots, errors } = validateAnswers(questions, raw);
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const run = async (tx: Tx) => {
    let submissionId = opts.submissionId;
    if (submissionId) {
      const [s] = await tx
        .select({ id: formSubmissions.id })
        .from(formSubmissions)
        .where(and(eq(formSubmissions.id, submissionId), eq(formSubmissions.formId, formId)))
        .limit(1);
      if (!s) throw new ServiceError("not_found", "No such submission.");
      await tx.update(formSubmissions).set({ updatedAt: new Date() }).where(eq(formSubmissions.id, submissionId));
      const asked = questions.map((q) => q.id);
      if (asked.length) {
        await tx.delete(formAnswers).where(and(eq(formAnswers.submissionId, submissionId), inArray(formAnswers.questionId, asked)));
      }
    } else {
      const [s] = await tx.insert(formSubmissions).values({ formId }).returning({ id: formSubmissions.id });
      submissionId = s!.id;
    }
    if (snapshots.length) {
      await tx.insert(formAnswers).values(
        snapshots.map((a) => ({ submissionId: submissionId!, questionId: a.questionId, position: a.position, label: a.label, kind: a.kind, value: a.value })),
      );
    }
    return submissionId;
  };

  const submissionId = opts.tx ? await run(opts.tx) : await db.transaction(run);
  return { ok: true, submissionId };
}

/**
 * A submission's answers, each under the label it was given, in the order the
 * questions stood when answered. Reads nothing but `form_answers`, so a reader
 * never needs the form's current questions — or to know what they are.
 */
export async function readSubmission(submissionId: string): Promise<AnswerSnapshot[]> {
  if (!UUID_RE.test(submissionId)) return [];
  const rows = await db
    .select()
    .from(formAnswers)
    .where(eq(formAnswers.submissionId, submissionId))
    .orderBy(asc(formAnswers.position), asc(formAnswers.createdAt));
  return rows.map((r) => ({ questionId: r.questionId, position: r.position, label: r.label, kind: r.kind, value: r.value }));
}

/** `readSubmission` for many submissions in one query, for a reader that lists
 *  them all at once (the proposals CSV). Same order within each. */
export async function readSubmissions(submissionIds: readonly string[]): Promise<Map<string, AnswerSnapshot[]>> {
  const ids = submissionIds.filter((id) => UUID_RE.test(id));
  const out = new Map<string, AnswerSnapshot[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return out;
  const rows = await db
    .select()
    .from(formAnswers)
    .where(inArray(formAnswers.submissionId, ids))
    .orderBy(asc(formAnswers.position), asc(formAnswers.createdAt));
  for (const r of rows) out.get(r.submissionId)?.push({ questionId: r.questionId, position: r.position, label: r.label, kind: r.kind, value: r.value });
  return out;
}

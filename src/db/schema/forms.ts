import { boolean, index, integer, jsonb, pgEnum, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import type { AnswerValue, FormChoice } from "../../lib/forms.js";

/**
 * A GENERAL FORM: questions, and the answers people give to them. The first user
 * is the conference call for proposals (docs/conference-proposals.md), and
 * nothing in these tables knows that: whatever a form is FOR points at it from
 * outside (`events.proposalsFormId`).
 *
 * 🛑 THE ANSWER MODEL is the reason this is four tables and not a jsonb column
 * on the host. Every answer keeps a snapshot of the question it answered, a
 * question with answers is archived rather than deleted, and `form_answers`
 * refuses (ON DELETE RESTRICT) to lose the question under an answer. The rules
 * themselves are pure and live in `lib/forms.ts`; migration
 * `20260925T122755_forms.sql` carries the long form.
 */
export const formQuestionKind = pgEnum("form_question_kind", ["short_text", "long_text", "one_choice", "several_choices", "yes_no", "file", "rating"]);

export const forms = pgTable("forms", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  /** The admin section whose staff may edit this form (lib/capabilities.ts). */
  section: text("section").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const formQuestions = pgTable(
  "form_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    formId: uuid("form_id")
      .notNull()
      .references(() => forms.id, { onDelete: "cascade" }),
    kind: formQuestionKind("kind").notNull(),
    label: text("label").notNull(),
    required: boolean("required").notNull().default(false),
    position: integer("position").notNull().default(0),
    /** The options of a one_choice / several_choices question, each with a
     *  stable id so a renamed option is still the same option. */
    choices: jsonb("choices").$type<FormChoice[]>().notNull().default([]),
    /** A file question's limits. Null on every other kind. */
    fileTypes: text("file_types").array(),
    maxFiles: integer("max_files"),
    /** A rating question's top mark: 5 (1 to 5) or 10 (0 to 10). Null on every other kind. */
    ratingMax: integer("rating_max"),
    /** Asked once for each session the person went to (a host that has
     *  sessions: event feedback), not once for the form. */
    perSession: boolean("per_session").notNull().default(false),
    /** Set when a question that has answers is removed. It leaves the form;
     *  its answers stay readable under the label they were given. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("form_questions_form_idx").on(t.formId, t.position)],
);

export const formSubmissions = pgTable(
  "form_submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    formId: uuid("form_id")
      .notNull()
      .references(() => forms.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("form_submissions_form_idx").on(t.formId)],
);

export const formAnswers = pgTable(
  "form_answers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    questionId: uuid("question_id")
      .notNull()
      .references(() => formQuestions.id, { onDelete: "restrict" }),
    /** The snapshot: where the question stood, what it said and what kind it
     *  was when this answer was given. */
    position: integer("position").notNull(),
    label: text("label").notNull(),
    kind: formQuestionKind("kind").notNull(),
    value: jsonb("value").$type<AnswerValue>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("form_answers_submission_question_unique").on(t.submissionId, t.questionId), index("form_answers_question_idx").on(t.questionId)],
);

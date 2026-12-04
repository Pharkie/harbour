import { boolean, check, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import type { FeedbackSession } from "../../lib/event-feedback.js";
import { events } from "./events.js";
import { forms, formSubmissions } from "./forms.js";
import { members } from "./members.js";

/**
 * FEEDBACK ON AN EVENT (services/event-feedback.ts). The questions are an
 * ordinary form (forms.ts); these tables hold the event's settings, who has
 * answered, and which answers carry a name.
 *
 * 🛑 THE THREE SETTINGS ARE STORED, NOT JUST SHOWN (lib/event-feedback.ts):
 * `named` and `hidden` keep the person on the response; `anonymous` keeps
 * nobody, and a check constraint holds it. Who has answered is a separate
 * table with no time and no link to the answers, so the once-each rule does
 * not undo an anonymous answer.
 */
export const eventFeedbackAnonymity = pgEnum("event_feedback_anonymity", ["named", "hidden", "anonymous"]);

export const eventFeedback = pgTable("event_feedback", {
  eventId: uuid("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  formId: uuid("form_id").references(() => forms.id, { onDelete: "set null" }),
  anonymity: eventFeedbackAnonymity("anonymity").notNull().default("hidden"),
  /** Each respondent may pick a more private setting than `anonymity`. */
  letChoose: boolean("let_choose").notNull().default(false),
  emailEnabled: boolean("email_enabled").notNull().default(true),
  /** London days after the event ends (lib/event-feedback.ts FEEDBACK_SEND_OPTIONS). */
  sendAfterDays: integer("send_after_days").notNull().default(1),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  recipientCount: integer("recipient_count").notNull().default(0),
  /** The sessions its per-session questions are asked about. Held here, by the
   *  feedback, and nowhere else: Harbour keeps no programme. */
  sessions: jsonb("sessions").$type<FeedbackSession[]>().notNull().default([]),
  /** Days the feedback stays open after its email (lib/event-feedback.ts FEEDBACK_OPEN_OPTIONS). */
  openDays: integer("open_days").notNull().default(7),
  /** The one reminder, two days before it closes. */
  reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
  /** The report to the event's organisers, once, after it closes. */
  reportSentAt: timestamp("report_sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const eventFeedbackRespondents = pgTable(
  "event_feedback_respondents",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.memberId] })],
);

export const eventFeedbackResponses = pgTable(
  "event_feedback_responses",
  {
    submissionId: uuid("submission_id")
      .primaryKey()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    anonymity: eventFeedbackAnonymity("anonymity").notNull(),
    /** Null on every anonymous answer, and once a named person is erased. */
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  },
  (t) => [
    index("event_feedback_responses_event_idx").on(t.eventId),
    check("event_feedback_responses_anonymous_unlinked", sql`${t.anonymity} <> 'anonymous' or ${t.memberId} is null`),
  ],
);

/** One person's answers about one session: a submission of the event's form
 *  holding only its per-session questions, under their response. */
export const eventFeedbackSessionAnswers = pgTable(
  "event_feedback_session_answers",
  {
    submissionId: uuid("submission_id")
      .primaryKey()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    responseId: uuid("response_id")
      .notNull()
      .references(() => eventFeedbackResponses.submissionId, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    sessionLabel: text("session_label").notNull(),
  },
  (t) => [index("event_feedback_session_answers_response_idx").on(t.responseId)],
);

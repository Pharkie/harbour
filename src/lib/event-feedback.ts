/**
 * FEEDBACK ON AN EVENT — the shared vocabulary and the pure rules
 * (services/event-feedback.ts stores and sends; the admin Feedback tab and the
 * public form read these).
 *
 * The questions are an ordinary form (lib/forms.ts). What feedback adds:
 *
 *  - THREE SETTINGS for who can see who wrote an answer, chosen per event by
 *    the organiser: named, hidden from organisers (the Society's superadmins
 *    can still find the writer of an abusive answer), and fully anonymous (no
 *    link to the person is stored at all). The organiser may let each person
 *    choose a MORE private setting than the event's own.
 *  - AN EMAIL a set number of London days after the event ends, to the people
 *    who booked and were not marked absent, with a link to their own form.
 *  - A CLOSING DAY: the feedback stays open a week (or two) from the day the
 *    email goes, which the email and the form both state. Two days before it
 *    closes, ONE reminder goes to those who have not answered; the day after,
 *    the event's organisers are emailed a PDF of the results.
 *  - THE RESULTS: counts, averages, the recommend score and every comment.
 *  - SESSIONS, for an event of several (the conference): the organiser lists
 *    them on the feedback itself (Harbour keeps no programme and no attendance
 *    per session), marks questions "for each session", and each person ticks
 *    the sessions they went to and answers those questions once for each.
 */

import { shiftDayKey } from "./format.js";
import { answerField, newChoiceId, type AnswerSnapshot, type AnswerValue, type FormQuestion, type QuestionInput, type RatingMax, type RawAnswer } from "./forms.js";

export const ANONYMITY_LEVELS = ["named", "hidden", "anonymous"] as const;
export type Anonymity = (typeof ANONYMITY_LEVELS)[number];
export const isAnonymity = (v: unknown): v is Anonymity => typeof v === "string" && (ANONYMITY_LEVELS as readonly string[]).includes(v);

/** What the organiser's choice is called, in the settings and the results. */
export const ANONYMITY_LABELS: Record<Anonymity, string> = {
  named: "Named",
  hidden: "Hidden from hosts",
  anonymous: "Fully anonymous",
};

/** What the person filling in the form is told applies to their answers. */
export const ANONYMITY_STATEMENTS: Record<Anonymity, string> = {
  named: "The hosts will see your name with your answers.",
  hidden: "The hosts will see your answers without your name. Only if an answer is abusive can we find out who wrote it.",
  anonymous: "Your answers are anonymous. We keep no link between you and them, so nobody can find out who wrote them.",
};

/** The respondent's own choice, when the organiser allows one: the option's label. */
export const ANONYMITY_CHOICES: Record<Anonymity, string> = {
  named: "Show my name to the hosts",
  hidden: "Hide my name from the hosts",
  anonymous: "Fully anonymous",
};

/** How private each setting is: higher hides more. */
const PRIVACY: Record<Anonymity, number> = { named: 0, hidden: 1, anonymous: 2 };

/** The settings a respondent may pick from: the event's own and anything more
 *  private, or only the event's own when the organiser has not let them choose. */
export function anonymityOptions(level: Anonymity, letChoose: boolean): Anonymity[] {
  if (!letChoose) return [level];
  return ANONYMITY_LEVELS.filter((l) => PRIVACY[l] >= PRIVACY[level]);
}

/** The setting an answer is stored under: the respondent's pick when it is one
 *  they may make, otherwise the event's own. Never LESS private than the event's. */
export function resolveAnonymity(level: Anonymity, letChoose: boolean, picked: unknown): Anonymity {
  return isAnonymity(picked) && anonymityOptions(level, letChoose).includes(picked) ? picked : level;
}

/** Whether a response under this setting shows its writer to the organisers. */
export const showsName = (a: Anonymity): boolean => a === "named";

// ── Sessions ─────────────────────────────────────────────────────────────────

/** A session the feedback asks about. The id is stable, so a renamed session
 *  keeps the answers given about it. */
export type FeedbackSession = { id: string; label: string };

export const SESSIONS_MAX = 40;
export const SESSION_LABEL_MAX = 200;
const SESSION_ID = /^[a-z0-9]{4,24}$/;

/** Check and tidy the organiser's list: blank rows dropped, each label once. */
export function normaliseSessions(input: readonly { id?: unknown; label?: unknown }[]): { ok: true; value: FeedbackSession[] } | { ok: false; error: string } {
  const out: FeedbackSession[] = [];
  const ids = new Set<string>();
  const labels = new Set<string>();
  for (const s of input) {
    const label = String(s.label ?? "").trim().replace(/\s+/g, " ");
    if (!label) continue;
    if (label.length > SESSION_LABEL_MAX) return { ok: false, error: `Keep each session under ${SESSION_LABEL_MAX} characters.` };
    if (labels.has(label.toLowerCase())) return { ok: false, error: `“${label}” is listed twice.` };
    labels.add(label.toLowerCase());
    let id = typeof s.id === "string" && SESSION_ID.test(s.id) && !ids.has(s.id) ? s.id : newChoiceId();
    while (ids.has(id)) id = newChoiceId();
    ids.add(id);
    out.push({ id, label });
  }
  if (out.length > SESSIONS_MAX) return { ok: false, error: `Up to ${SESSIONS_MAX} sessions.` };
  return { ok: true, value: out };
}

/** The prefix a session's copy of the per-session questions posts under. */
export const sessionPrefix = (sessionId: string): string => `s_${sessionId}_`;
/** The name of the "I went to this session" box. */
export const ATTENDED_FIELD = "attended";

/** A posted form, read: the answers to the form's own questions, the sessions
 *  ticked, and each ticked session's answers to the per-session questions. */
export type FeedbackPost = { answers: Record<string, RawAnswer>; attended: string[]; sessions: Record<string, Record<string, RawAnswer>> };

/** A feedback form takes no files, so a file question (an organiser may add
 *  one) is read as nothing. */
export function readFeedbackPost(getAll: (name: string) => (string | File)[], questions: readonly FormQuestion[], sessions: readonly FeedbackSession[] = []): FeedbackPost {
  const strings = (name: string) => getAll(name).filter((v): v is string => typeof v === "string");
  const read = (prefix: string, qs: readonly FormQuestion[]) => {
    const out: Record<string, RawAnswer> = {};
    for (const q of qs) {
      const values = strings(`${prefix}${answerField(q.id)}`);
      out[q.id] = q.kind === "several_choices" ? values : q.kind === "file" ? [] : values[0];
    }
    return out;
  };
  const perSession = questions.filter((q) => q.perSession);
  const ticked = new Set(strings(ATTENDED_FIELD));
  const attended = perSession.length ? sessions.filter((s) => ticked.has(s.id)).map((s) => s.id) : [];
  return {
    answers: read("", questions.filter((q) => !q.perSession)),
    attended,
    sessions: Object.fromEntries(attended.map((id) => [id, read(sessionPrefix(id), perSession)])),
  };
}

// ── When the email goes ──────────────────────────────────────────────────────

export const FEEDBACK_SEND_OPTIONS = [
  { days: 1, label: "The day after" },
  { days: 2, label: "2 days after" },
  { days: 7, label: "A week after" },
] as const;
export const isFeedbackSendDays = (n: unknown): n is number => FEEDBACK_SEND_OPTIONS.some((o) => o.days === n);
export const feedbackSendLabel = (days: number): string => FEEDBACK_SEND_OPTIONS.find((o) => o.days === days)?.label ?? `${days} days after`;

/** The hour (UTC, as its cron says) the daily feedback job runs: 09:00, which
 *  is 9 or 10 in the morning in London. */
export const FEEDBACK_RUN_UTC = { hour: 9, minute: 0 } as const;

/** How long the feedback stays open, counted from the day the email goes. */
export const FEEDBACK_OPEN_OPTIONS = [
  { days: 7, label: "One week" },
  { days: 14, label: "Two weeks" },
] as const;
export const isFeedbackOpenDays = (n: unknown): n is number => FEEDBACK_OPEN_OPTIONS.some((o) => o.days === n);

/** The reminder goes this many days before the closing day. */
export const FEEDBACK_REMINDER_DAYS_BEFORE = 2;

/** The last London day feedback is taken: `openDays` after the day the email
 *  went (or goes). Open through that day, closed from the next. */
export const feedbackCloseDay = (emailDay: string, openDays: number): string => shiftDayKey(emailDay, openDays);

/** Is the feedback closed on `today` (a London day key)? */
export const isFeedbackClosed = (closeDay: string, today: string): boolean => today > closeDay;

/** The defaults an event with no settings row takes. */
export const FEEDBACK_DEFAULTS = { anonymity: "hidden" as Anonymity, letChoose: false, emailEnabled: true, sendAfterDays: 1, openDays: 7 };

/** A missed run (the box down that morning) is made up for this many days
 *  later, and no more: an email weeks after an event reads as a mistake. */
export const FEEDBACK_CATCH_UP_DAYS = 2;

// ── The default form ─────────────────────────────────────────────────────────

/** The questions every event's form starts with, before the organiser edits it. */
export const DEFAULT_FEEDBACK_QUESTIONS: QuestionInput[] = [
  { kind: "rating", label: "How was the event?", required: true, ratingMax: 5 },
  { kind: "rating", label: "How likely are you to recommend the Society’s events to a colleague?", required: true, ratingMax: 10 },
  { kind: "long_text", label: "Any comments?", required: false },
];

// ── The results ──────────────────────────────────────────────────────────────

/** One answered form as the results read it: its answers, and the name of who
 *  wrote it when the setting it was given under shows one. */
export type FeedbackResponse = {
  id: string;
  anonymity: Anonymity;
  /** Null unless the response is named (or the reader may see a hidden name). */
  name: string | null;
  /** The London day it was given (a fully anonymous answer keeps only the day). */
  day: string;
  answers: AnswerSnapshot[];
  /** Its answers about each session the person went to, under the session's
   *  label as it read then. */
  sessions: { id: string; label: string; answers: AnswerSnapshot[] }[];
};

export type RatingSummary = {
  kind: "rating";
  label: string;
  max: RatingMax;
  answered: number;
  /** To one decimal place, or null with no answers. */
  average: number | null;
  /** How many gave each mark, lowest mark first. */
  counts: { mark: number; n: number }[];
  /** On a 0 to 10 scale: the percentage of 9s and 10s less the percentage of
   *  0 to 6, a whole number from −100 to 100. Null on 1 to 5, or with no answers. */
  recommendScore: number | null;
};

export type ChoiceSummary = { kind: "choice"; label: string; answered: number; counts: { label: string; n: number }[] };
export type TextSummary = { kind: "text"; label: string; answered: number; comments: { text: string; name: string | null; responseId: string }[] };
export type QuestionSummary = RatingSummary | ChoiceSummary | TextSummary;

/** The recommend score of a set of 0 to 10 marks. */
export function recommendScore(marks: readonly number[]): number | null {
  if (marks.length === 0) return null;
  const promoters = marks.filter((m) => m >= 9).length;
  const detractors = marks.filter((m) => m <= 6).length;
  return Math.round(((promoters - detractors) / marks.length) * 100);
}

export function average(marks: readonly number[]): number | null {
  if (marks.length === 0) return null;
  return Math.round((marks.reduce((a, b) => a + b, 0) / marks.length) * 10) / 10;
}

/**
 * Summarise every question the responses answered, in the order the questions
 * stood. Grouped by question id, under the label the latest answer gave it, so
 * a question renamed after some people answered still reads as one.
 */
export function summarise(responses: readonly FeedbackResponse[]): QuestionSummary[] {
  type Group = { position: number; label: string; items: { value: AnswerValue; r: FeedbackResponse }[] };
  const groups = new Map<string, Group>();
  for (const r of responses) {
    for (const a of r.answers) {
      const g = groups.get(a.questionId) ?? { position: a.position, label: a.label, items: [] };
      g.items.push({ value: a.value, r });
      groups.set(a.questionId, g);
    }
  }
  const ordered = [...groups.values()].sort((a, b) => a.position - b.position);
  return ordered.map((g): QuestionSummary => {
    const first = g.items[0]!.value;
    if ("rating" in first) {
      const max = first.max;
      const marks = g.items.map((i) => ("rating" in i.value ? i.value.rating : null)).filter((m): m is number => m !== null);
      const low = max === 10 ? 0 : 1;
      const counts = Array.from({ length: max - low + 1 }, (_, k) => ({ mark: low + k, n: marks.filter((m) => m === low + k).length }));
      return { kind: "rating", label: g.label, max, answered: marks.length, average: average(marks), counts, recommendScore: max === 10 ? recommendScore(marks) : null };
    }
    if ("choices" in first || "yes" in first) {
      const tally = new Map<string, number>();
      for (const i of g.items) {
        const labels = "choices" in i.value ? i.value.choices.map((c) => c.label) : "yes" in i.value ? [i.value.yes ? "Yes" : "No"] : [];
        for (const l of labels) tally.set(l, (tally.get(l) ?? 0) + 1);
      }
      return { kind: "choice", label: g.label, answered: g.items.length, counts: [...tally.entries()].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n) };
    }
    const comments = g.items
      .map((i) => ({ text: "text" in i.value ? i.value.text : "files" in i.value ? i.value.files.map((f) => f.name).join(", ") : "", name: i.r.name, responseId: i.r.id }))
      .filter((c) => c.text);
    return { kind: "text", label: g.label, answered: comments.length, comments };
  });
}

// ── What the admin screen is sent ────────────────────────────────────────────

export type FeedbackEmailStatus = "scheduled" | "sent" | "off" | "missed" | "cancelled";

export type FeedbackAdmin = {
  formId: string | null;
  anonymity: Anonymity;
  letChoose: boolean;
  emailEnabled: boolean;
  sendAfterDays: number;
  /** The London day the email goes (or went). */
  sendOn: string;
  emailStatus: FeedbackEmailStatus;
  sentAt: string | null;
  recipientCount: number;
  /** People who may answer: booked and not marked absent. */
  eligible: number;
  responses: number;
  sessions: FeedbackSession[];
  /** Has the event ended, so the form is open to the people who came? */
  ended: boolean;
  /** Days it stays open after the email; fixed once the email has gone. */
  openDays: number;
  /** The last London day it takes answers. */
  closesOn: string;
  closed: boolean;
  /** When the organisers' report went, if it has. */
  reportSentAt: string | null;
};

/** One session's results: its per-session questions, summarised over the
 *  people who said they went. */
export type SessionResults = { id: string; label: string; answered: number; questions: QuestionSummary[] };

export type FeedbackResults = {
  total: number;
  eligible: number;
  questions: QuestionSummary[];
  sessions: SessionResults[];
  responses: FeedbackResponse[];
  /** May this reader look up who wrote a hidden answer? Superadmins only. */
  canFindWriter: boolean;
};

import { SESSION_KIND_LABEL, type ProposalSessionKind } from "./conference-proposals";
import { answerText, type AnswerSnapshot, type QuestionKind } from "./forms";
import { isoDate, oneLine, plain, yesNo } from "./export-format";

/**
 * REVIEWING A CALL FOR PROPOSALS (docs/conference-proposals.md): the
 * vocabulary the review service, its routes and the admin screen share. Apart
 * from lib/conference-proposals.ts, which the public form imports, so that
 * nothing here rides into the proposer's bundle.
 */

export const PROPOSAL_DECISIONS = ["accepted", "declined"] as const;
export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];
export const isProposalDecision = (v: unknown): v is ProposalDecision => v === "accepted" || v === "declined";

export const DECISION_LABEL: Record<ProposalDecision, string> = { accepted: "Accepted", declined: "Declined" };

export const PRIVACY_CASE_PATTERN = "[1-9][0-9]{0,11}";

/** The reviewer's note goes into an email as written. A letter, not an essay. */
export const MAX_DECISION_NOTE = 4000;

/** Who proposed, as the review screen shows them. A member's name and email
 *  come from their record; a guest's are what they typed. */
export type Proposer = { name: string; email: string; memberId: string | null };

/** One row of the review list. Dates are ISO strings: this crosses the wire. */
export type ProposalRow = {
  /** A protected guest stays signed out, even once a record is confirmed. */
  privacyReview?: "held" | "resolved";
  canResolvePrivacy?: boolean;
  id: string;
  title: string;
  sessionKind: ProposalSessionKind;
  sentAt: string;
  decision: ProposalDecision | null;
  proposer: Proposer;
  /** A GUEST proposal whose email is a member's today: that
   *  member, for the one-click Link. Null for a member's own proposal. */
  match: { memberId: string; name: string } | null;
  /** Already on the event's speakers: a member in its linked people or by
   *  address among its guest speakers, a guest by name among those. */
  inSpeakers: boolean;
};

export type ProposalFile = { key: string; name: string; bytes: number };

/** One answer as the review screen shows it, from its snapshot alone. */
export type ProposalAnswer = { label: string; kind: QuestionKind; text: string; files: ProposalFile[] };

export type ProposalDetail = ProposalRow & {
  summary: string;
  decisionNote: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  answers: ProposalAnswer[];
};

export type ProposalsList = {
  eventTitle: string;
  eventSlug: string;
  proposals: ProposalRow[];
};

/** A snapshot, as the review screen shows it: the text, or the files. */
export const proposalAnswer = (a: Pick<AnswerSnapshot, "label" | "kind" | "value">): ProposalAnswer => ({
  label: a.label,
  kind: a.kind,
  text: "files" in a.value ? "" : answerText(a.value),
  files: "files" in a.value ? a.value.files.map((f) => ({ key: f.key, name: f.name, bytes: f.bytes })) : [],
});

export const proposalsCsvFilename = (eventSlug: string): string => `proposals-${eventSlug}.csv`;

/** What the CSV needs of one proposal. */
export type ProposalCsvInput = {
  sentAt: Date;
  decision: ProposalDecision | null;
  title: string;
  sessionKind: ProposalSessionKind;
  name: string;
  email: string;
  member: boolean | null;
  summary: string;
  note: string | null;
  answers: Pick<AnswerSnapshot, "questionId" | "label" | "position" | "value">[];
};

/**
 * THE PROPOSALS CSV: one row per proposal, the core columns, then ONE COLUMN
 * PER QUESTION AND WORDING in the snapshots (docs/conference-proposals.md, "How
 * answers are kept"). Read from the answers alone, so a question archived or
 * reworded since still has its column, under the words it was answered with.
 *
 * 🛑 KEYED BY QUESTION, NOT BY LABEL. The builder lets two questions share a
 * label ("Comments" twice), and a column per label would keep only the second
 * answer of each proposal. A label that heads more than one column is numbered
 * from its second: "Comments", "Comments (2)".
 *
 * Columns follow the order the questions stood in: a column's place is the
 * lowest position any answer gave it. House format (docs/data-export.md):
 * dates YYYY-MM-DD, Yes/No, blank means blank, free text on one line.
 */
export function proposalsCsvTable(rows: readonly ProposalCsvInput[]): { header: string[]; body: string[][] } {
  const keyOf = (a: { questionId: string; label: string }) => `${a.questionId}\u0000${a.label}`;
  const columns = new Map<string, { label: string; place: number }>();
  for (const r of rows)
    for (const a of r.answers) {
      const col = columns.get(keyOf(a));
      columns.set(keyOf(a), { label: a.label, place: Math.min(col?.place ?? Infinity, a.position) });
    }
  const keys = [...columns.entries()].sort(([, x], [, y]) => x.place - y.place || x.label.localeCompare(y.label)).map(([k]) => k);
  const seen = new Map<string, number>();
  const headings = keys.map((k) => {
    const label = columns.get(k)!.label;
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    return n === 1 ? label : `${label} (${n})`;
  });
  const header = ["Sent", "Decision", "Session title", "Session kind", "Name", "Email", "Member", "Summary", "Note", ...headings];
  const body = rows.map((r) => {
    const byKey = new Map(r.answers.map((a) => [keyOf(a), a]));
    return [
      isoDate(r.sentAt),
      r.decision ? DECISION_LABEL[r.decision] : "",
      oneLine(r.title),
      SESSION_KIND_LABEL[r.sessionKind],
      plain(r.name),
      plain(r.email),
      yesNo(r.member),
      oneLine(r.summary),
      oneLine(r.note),
      ...keys.map((k) => {
        const a = byKey.get(k);
        return a ? oneLine(answerText(a.value)) : "";
      }),
    ];
  });
  return { header, body };
}

import { isEmailAddress } from "./email-address";
import { answerField, answerFor, FILE_MAX_BYTES, KIND_LABELS, validateAnswers, type FixedQuestion, type FormQuestion, type RawAnswer } from "./forms";

/**
 * THE CALL FOR PROPOSALS' FIXED CORE (docs/conference-proposals.md). Harbour
 * acts on these answers, so it keeps them itself, on the proposal, and the
 * organisers' form builder shows them locked above their own questions.
 *
 * 🛑 WHO IS PROPOSING IS NOT ASKED OF A MEMBER. Signed in, the proposal is
 * linked to their record and their name and email come from it ("never ask a
 * member for something the Society already holds"). The two fields below are
 * what a GUEST sees, which is also what the preview shows: the public form, as
 * somebody without an account meets it.
 */
export const PROPOSAL_SESSION_KINDS = [
  { id: "talk", label: "Talk" },
  { id: "workshop", label: "Workshop" },
  { id: "poster", label: "Poster" },
] as const;

export type ProposalSessionKind = (typeof PROPOSAL_SESSION_KINDS)[number]["id"];

export const PROPOSAL_CORE: FixedQuestion[] = [
  { key: "name", kind: "short_text", label: "Your name", required: true, autoComplete: "name" },
  { key: "email", kind: "short_text", label: "Your email", required: true, inputType: "email", autoComplete: "email" },
  { key: "title", kind: "short_text", label: "Session title", required: true },
  { key: "summary", kind: "long_text", label: "Summary", required: true },
  { key: "sessionKind", kind: "one_choice", label: "Session kind", required: true, choices: PROPOSAL_SESSION_KINDS.map((k) => ({ ...k })) },
];

/** How the builder names the core in its list: one row per thing Harbour keeps,
 *  so name and email read as the single fact they are. */
export const PROPOSAL_CORE_ROWS: { label: string; detail: string }[] = [
  { label: "Who is proposing", detail: "Name and email" },
  { label: "Session title", detail: KIND_LABELS.short_text },
  { label: "Summary", detail: KIND_LABELS.long_text },
  { label: "Session kind", detail: "Talk, workshop or poster" },
];

// ── Proposing a session ─────────────────────────────────────────────────────

export const SESSION_KIND_LABEL: Record<ProposalSessionKind, string> = Object.fromEntries(PROPOSAL_SESSION_KINDS.map((k) => [k.id, k.label])) as Record<
  ProposalSessionKind,
  string
>;

export const isSessionKind = (v: unknown): v is ProposalSessionKind => typeof v === "string" && PROPOSAL_SESSION_KINDS.some((k) => k.id === v);

/** The two core fields a GUEST fills and a member never sees: a member's name
 *  and email come from their record. */
const GUEST_ONLY = new Set(["name", "email"]);

/** The core as the public form draws it for this reader. */
export const proposalCoreFor = (guest: boolean): FixedQuestion[] => (guest ? PROPOSAL_CORE : PROPOSAL_CORE.filter((q) => !GUEST_ONLY.has(q.key)));

/** A proposal's own columns, checked. `guest` is null for a member's proposal. */
export type ProposalCore = {
  title: string;
  summary: string;
  sessionKind: ProposalSessionKind;
  guest: { name: string; email: string } | null;
};

/**
 * Check the fixed core. It is held to the SAME rules as the organisers'
 * questions of the same kind (`answerFor`), so "Session title" and a short
 * answer cannot come to take different lengths. Errors are keyed by the
 * field's own name, as the form posts it.
 */
export function validateProposalCore(
  raw: Readonly<Record<string, RawAnswer>>,
  opts: { guest: boolean },
): { ok: true; value: ProposalCore } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const text: Record<string, string> = {};
  let kind: ProposalSessionKind | null = null;
  for (const f of proposalCoreFor(opts.guest)) {
    const asQuestion: FormQuestion = { id: f.key, kind: f.kind, label: f.label, required: f.required, position: 0, choices: f.choices ?? [], fileTypes: null, maxFiles: null, ratingMax: null, perSession: false };
    const r = answerFor(asQuestion, raw[f.key]);
    if (!r.ok) {
      errors[f.key] = r.error;
      continue;
    }
    if (r.value && "text" in r.value) text[f.key] = r.value.text;
    if (r.value && "choices" in r.value) {
      const id = r.value.choices[0]?.id;
      if (isSessionKind(id)) kind = id;
    }
  }
  if (opts.guest && text.email !== undefined && !isEmailAddress(text.email)) errors.email = "That doesn’t look like an email address.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  if (!kind) return { ok: false, errors: { sessionKind: "Answer this question." } };
  return {
    ok: true,
    value: {
      title: text.title!,
      summary: text.summary!,
      sessionKind: kind,
      guest: opts.guest ? { name: text.name!, email: text.email!.trim().toLowerCase() } : null,
    },
  };
}

/**
 * WHERE A CALL STANDS, from the four facts that decide it.
 *
 * 🛑 THE CLOSING DAY IS WHAT OPENS IT. A call with no closing day is not open,
 * so the organisers can build the questions in peace and publish the call by
 * giving it a day. It runs to the END of that day, London time: a call that
 * "closes on 1 March" takes a proposal sent at 23:30 on 1 March.
 *
 *   open   — proposals are taken today
 *   closed — the day has passed; the page says when it closed
 *   none   — nothing to show: no day, no questions, or the event is not live
 */
export type CallState = "open" | "closed" | "none";

export function callState(c: { closeOn: string | null; today: string; questions: number; published: boolean; cancelled: boolean }): CallState {
  if (!c.published || c.cancelled || !c.closeOn || c.questions === 0) return "none";
  return c.today <= c.closeOn ? "open" : "closed";
}

/**
 * The most a proposal's request body may declare, checked BEFORE it is read
 * (the upload rule in docs/conventions.md). Every file a form could take at
 * Harbour's one size limit, plus a megabyte for the words and the multipart
 * framing, which the longest answers allowed come nowhere near.
 */
export function maxProposalBodyBytes(questions: readonly Pick<FormQuestion, "kind" | "maxFiles">[]): number {
  const files = questions.filter((q) => q.kind === "file").reduce((n, q) => n + (q.maxFiles ?? 1), 0);
  return files * FILE_MAX_BYTES + 1024 * 1024;
}

/** One posted value: text, or a file. `FormDataEntryValue`, spelled out so
 *  this file needs no DOM types beyond `File`. */
type Posted = string | File;

/**
 * READ A POSTED PROPOSAL, THE SAME WAY ON BOTH SIDES. The form checks itself in
 * the browser before it sends, and the server checks again on the way in; both
 * read the post through this, so they cannot disagree about what was sent.
 *
 * `answers` is keyed by question id, ready for `validateAnswers`: a file
 * question's answer is the files' names, sizes and declared types, with no
 * storage key yet (the server stores them only once everything else passes).
 */
export function readProposalPost(
  getAll: (name: string) => Posted[],
  questions: readonly FormQuestion[],
  guest: boolean,
): { core: Record<string, RawAnswer>; answers: Record<string, RawAnswer>; files: Record<string, File[]> } {
  const text = (name: string): string | undefined => getAll(name).find((v): v is string => typeof v === "string");
  const core: Record<string, RawAnswer> = {};
  for (const f of proposalCoreFor(guest)) core[f.key] = text(f.key);

  const answers: Record<string, RawAnswer> = {};
  const files: Record<string, File[]> = {};
  for (const q of questions) {
    const name = answerField(q.id);
    if (q.kind === "file") {
      // An empty file input still posts a File, with no name and no bytes.
      const chosen = getAll(name).filter((v): v is File => typeof v !== "string" && (v.size > 0 || v.name !== ""));
      files[q.id] = chosen;
      answers[q.id] = chosen.map((f) => ({ key: "", name: f.name, bytes: f.size, type: f.type }));
    } else if (q.kind === "several_choices") {
      answers[q.id] = getAll(name).filter((v): v is string => typeof v === "string");
    } else {
      answers[q.id] = text(name);
    }
  }
  return { core, answers, files };
}

/** Every problem with a post, keyed by the field it belongs to (a core key, or
 *  `q_<question id>`), which is how `FormFields` takes its errors. */
export function proposalErrors(
  questions: readonly FormQuestion[],
  read: { core: Readonly<Record<string, RawAnswer>>; answers: Readonly<Record<string, RawAnswer>> },
  guest: boolean,
): Record<string, string> {
  const core = validateProposalCore(read.core, { guest });
  const { errors } = validateAnswers(questions, read.answers);
  return {
    ...(core.ok ? {} : core.errors),
    ...Object.fromEntries(Object.entries(errors).map(([id, e]) => [answerField(id), e])),
  };
}

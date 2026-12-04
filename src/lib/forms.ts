/**
 * THE FORM BUILDER'S RULES — pure, so the service, the admin editor and the
 * public form (PR 2 of docs/conference-proposals.md) apply the same ones.
 *
 * A form is an ordered list of questions of seven kinds. Nothing here knows what
 * a form is for: a host (the conference call for proposals is the first) owns a
 * form and may show a few FIXED questions of its own above it, which it stores
 * itself and which this module only describes for display.
 *
 * 🛑 THE ANSWER MODEL, which is what makes editing a form safe once people have
 * answered it:
 *
 *  1. An answer is stored with a SNAPSHOT of its question: label, kind, the
 *     position it stood at, and for a choice the label of every option picked.
 *     A reader lists a submission from its answers alone, and an edit to the
 *     question afterwards changes nothing it shows.
 *  2. A question with answers is ARCHIVED when removed, never deleted
 *     (`removalFor`). The database backs this with ON DELETE RESTRICT.
 *  3. A question's KIND is fixed once it has answers (`kindLocked`): an answer
 *     given to "Choose one" is not an answer to "Long text".
 *  4. Options carry stable ids, so renaming one keeps the answers that picked
 *     it, and removing one leaves it in each snapshot that already has it.
 */

import { DOCUMENT_MAX_BYTES } from "./site-blocks.js";

/** The seven kinds, in the order the Add buttons and the Kind menu list them:
 *  the two text kinds, yes or no, the two choices, a rating, then a file. The database
 *  enum's order is its own and does not follow this. */
export const QUESTION_KINDS = ["short_text", "long_text", "yes_no", "one_choice", "several_choices", "rating", "file"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/** What the office calls each kind, on every screen that names one. */
export const KIND_LABELS: Record<QuestionKind, string> = {
  short_text: "Short text",
  long_text: "Long text",
  yes_no: "Yes or no",
  one_choice: "Choose one",
  several_choices: "Choose many",
  rating: "Rating",
  file: "File upload",
};

export const isQuestionKind = (v: unknown): v is QuestionKind => typeof v === "string" && (QUESTION_KINDS as readonly string[]).includes(v);

export const isChoiceKind = (k: QuestionKind): boolean => k === "one_choice" || k === "several_choices";

export type FormChoice = { id: string; label: string };

/** A rating's scales, by their top mark: 1 to 5, and 0 to 10 (the recommend
 *  score's). The bottom mark follows from the top. */
export const RATING_MAXES = [5, 10] as const;
export type RatingMax = (typeof RATING_MAXES)[number];
export const RATING_SCALE_LABELS: Record<RatingMax, string> = { 5: "1 to 5", 10: "0 to 10" };
export const ratingMin = (max: RatingMax): number => (max === 10 ? 0 : 1);
/** Every mark on a scale, lowest first. */
export const ratingMarks = (max: RatingMax): number[] => Array.from({ length: max - ratingMin(max) + 1 }, (_, i) => ratingMin(max) + i);
export const isRatingMax = (v: unknown): v is RatingMax => v === 5 || v === 10;

export const FILE_TYPES = ["pdf", "word", "image"] as const;
export type FileType = (typeof FILE_TYPES)[number];
export const FILE_TYPE_LABELS: Record<FileType, string> = { pdf: "PDF", word: "Word", image: "Image" };
/** What each file type admits: the extensions for an `accept` attribute and
 *  the MIME types a stored file is checked against. */
export const FILE_TYPE_ACCEPT: Record<FileType, { ext: string[]; mime: string[] }> = {
  pdf: { ext: [".pdf"], mime: ["application/pdf"] },
  word: {
    ext: [".doc", ".docx"],
    mime: ["application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  },
  image: { ext: [".jpg", ".jpeg", ".png", ".webp"], mime: ["image/jpeg", "image/png", "image/webp"] },
};

/** The bound a file question's count must sit inside, and where a new one starts. */
export const FILE_LIMITS = { maxFiles: 5 } as const;
export const FILE_DEFAULTS = { fileTypes: ["pdf", "word"] as FileType[], maxFiles: 1 };

/**
 * 🛑 ONE SIZE FOR EVERY FILE QUESTION, AND IT IS NOT THE FORM'S TO SET. How
 * large a file may be is Harbour's upload rule, not a question
 * of what the organisers want to ask, so a file answer takes the limit the Files
 * screen already keeps for documents. Reused, not restated: a second number is
 * how two screens come to promise two different limits.
 */
export const FILE_MAX_BYTES = DOCUMENT_MAX_BYTES;
const FILE_MAX_MB = Math.round(FILE_MAX_BYTES / 1024 / 1024);

export const LABEL_MAX = 300;
export const SHORT_TEXT_MAX = 500;
export const LONG_TEXT_MAX = 10_000;
export const CHOICES_MAX = 30;

/** A question as the builder and the public form see it. */
export type FormQuestion = {
  id: string;
  kind: QuestionKind;
  label: string;
  required: boolean;
  position: number;
  choices: FormChoice[];
  fileTypes: FileType[] | null;
  maxFiles: number | null;
  /** A rating question's scale. Null on every other kind. */
  ratingMax: RatingMax | null;
  /** Asked once for each of the host's sessions the person went to (event
   *  feedback); false on every other host's questions. */
  perSession: boolean;
};

/** A question as the builder lists it: the question, and how many people have
 *  answered it, which decides whether it can change kind or be deleted. */
export type BuilderQuestion = FormQuestion & { answerCount: number };

export type BuilderForm = { id: string; title: string; questions: BuilderQuestion[]; submissionCount: number };

/**
 * One of a HOST's own questions, shown locked above the form's. The host stores
 * the answer in its own columns (the conference keeps a proposal's title on the
 * proposal), which is why it is not a row in `form_questions`.
 */
export type FixedQuestion = {
  key: string;
  kind: QuestionKind;
  label: string;
  required: boolean;
  choices?: FormChoice[];
  /** An email address is typed into an email field. */
  inputType?: "email";
  /** What the browser may fill it with, for a question about the person. */
  autoComplete?: "name" | "email";
};

/** The fields a question is written with. `choices` may carry ids (an edit) or
 *  not (a new option). */
export type QuestionInput = {
  kind: QuestionKind;
  label: string;
  required?: boolean;
  choices?: { id?: string; label: string }[];
  fileTypes?: FileType[] | null;
  maxFiles?: number | null;
  ratingMax?: number | null;
  perSession?: boolean;
};

export type QuestionFields = Omit<FormQuestion, "id" | "position">;

const CHOICE_ID = /^[a-z0-9]{4,24}$/;

/** A new option's id. Unique within its question is all it needs to be. */
export function newChoiceId(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A question with answers is archived; one without is deleted outright. */
export function removalFor(answerCount: number): "delete" | "archive" {
  return answerCount > 0 ? "archive" : "delete";
}

/** Once anyone has answered a question, its kind is what they answered. */
export function kindLocked(answerCount: number): boolean {
  return answerCount > 0;
}

/**
 * Check and tidy a question before it is stored. `current` and `answerCount`
 * are given for an edit, so the kind lock can be applied.
 */
export function normaliseQuestion(
  input: QuestionInput,
  opts: { current?: Pick<FormQuestion, "kind">; answerCount?: number } = {},
): { ok: true; value: QuestionFields } | { ok: false; error: string } {
  if (!isQuestionKind(input.kind)) return { ok: false, error: "Choose what kind of question this is." };
  if (opts.current && input.kind !== opts.current.kind && kindLocked(opts.answerCount ?? 0)) {
    return { ok: false, error: "This question has answers, so its kind can’t change." };
  }
  const label = (input.label ?? "").trim().replace(/\s+/g, " ");
  if (!label) return { ok: false, error: "Write the question." };
  if (label.length > LABEL_MAX) return { ok: false, error: `Keep the question under ${LABEL_MAX} characters.` };

  const base = { kind: input.kind, label, required: input.required === true, choices: [] as FormChoice[], fileTypes: null, maxFiles: null, ratingMax: null, perSession: input.perSession === true };

  if (input.kind === "rating") {
    const max = input.ratingMax ?? 5;
    if (!isRatingMax(max)) return { ok: false, error: "Choose 1 to 5 or 0 to 10." };
    return { ok: true, value: { ...base, ratingMax: max } };
  }

  if (isChoiceKind(input.kind)) {
    const seenIds = new Set<string>();
    const seenLabels = new Set<string>();
    const choices: FormChoice[] = [];
    for (const c of input.choices ?? []) {
      const l = (c.label ?? "").trim().replace(/\s+/g, " ");
      if (!l) continue;
      const folded = l.toLowerCase();
      if (seenLabels.has(folded)) return { ok: false, error: `“${l}” is listed twice.` };
      seenLabels.add(folded);
      let id = typeof c.id === "string" && CHOICE_ID.test(c.id) && !seenIds.has(c.id) ? c.id : newChoiceId();
      while (seenIds.has(id)) id = newChoiceId();
      seenIds.add(id);
      choices.push({ id, label: l });
    }
    if (choices.length < 2) return { ok: false, error: "Give at least two options." };
    if (choices.length > CHOICES_MAX) return { ok: false, error: `Up to ${CHOICES_MAX} options.` };
    return { ok: true, value: { ...base, choices } };
  }

  if (input.kind === "file") {
    const types = [...new Set(input.fileTypes ?? FILE_DEFAULTS.fileTypes)].filter((t): t is FileType => (FILE_TYPES as readonly string[]).includes(t));
    if (types.length === 0) return { ok: false, error: "Allow at least one kind of file." };
    const maxFiles = input.maxFiles ?? FILE_DEFAULTS.maxFiles;
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > FILE_LIMITS.maxFiles) {
      return { ok: false, error: `Allow between 1 and ${FILE_LIMITS.maxFiles} files.` };
    }
    // In FILE_TYPES order, so the label reads the same whatever order they were ticked.
    return { ok: true, value: { ...base, fileTypes: FILE_TYPES.filter((t) => types.includes(t)), maxFiles } };
  }

  return { ok: true, value: base };
}

/** The name a question's answer posts under. Its own questions' names are the
 *  host's (a fixed question posts under its key); the form's are this. */
export const answerField = (questionId: string): string => `q_${questionId}`;

// ── Answers ──────────────────────────────────────────────────────────────────

/** A file a host has already stored (PR 2 owns the upload); the answer keeps
 *  the pointer and what the person called it. */
export type StoredFile = { key: string; name: string; bytes: number; type: string };

/** What an answer holds, by kind. An unanswered optional question has no row. */
export type AnswerValue = { text: string } | { choices: FormChoice[] } | { yes: boolean } | { files: StoredFile[] } | { rating: number; max: RatingMax };

/** What arrives from a form: a string for text and one choice, strings for
 *  several choices, "yes"/"no" or a boolean for yes or no, stored files for a
 *  file question. */
export type RawAnswer = string | string[] | boolean | number | StoredFile[] | null | undefined;

/** An answer with its question as it stood when answered. */
export type AnswerSnapshot = {
  questionId: string;
  position: number;
  label: string;
  kind: QuestionKind;
  value: AnswerValue;
};

const REQUIRED = "Answer this question.";

/** One question's answer, checked. `null` means unanswered (allowed when the
 *  question is optional). */
export function answerFor(q: FormQuestion, raw: RawAnswer): { ok: true; value: AnswerValue | null } | { ok: false; error: string } {
  const none = (): { ok: true; value: null } | { ok: false; error: string } => (q.required ? { ok: false, error: REQUIRED } : { ok: true, value: null });

  switch (q.kind) {
    case "short_text":
    case "long_text": {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (!text) return none();
      const max = q.kind === "short_text" ? SHORT_TEXT_MAX : LONG_TEXT_MAX;
      if (text.length > max) return { ok: false, error: `Keep this under ${max.toLocaleString("en-GB")} characters.` };
      return { ok: true, value: { text } };
    }
    case "one_choice":
    case "several_choices": {
      const ids = (Array.isArray(raw) ? raw : typeof raw === "string" && raw ? [raw] : []).filter((x): x is string => typeof x === "string");
      if (ids.length === 0) return none();
      if (q.kind === "one_choice" && new Set(ids).size > 1) return { ok: false, error: "Choose one." };
      const unknown = ids.find((id) => !q.choices.some((c) => c.id === id));
      if (unknown !== undefined) return { ok: false, error: "That option is no longer on the form." };
      // In the question's own order, with the labels as they read today — which
      // is what the snapshot then keeps.
      return { ok: true, value: { choices: q.choices.filter((c) => ids.includes(c.id)).map((c) => ({ id: c.id, label: c.label })) } };
    }
    case "yes_no": {
      const yes = raw === true || raw === "yes" ? true : raw === false || raw === "no" ? false : null;
      if (yes === null) return none();
      return { ok: true, value: { yes } };
    }
    case "rating": {
      const max = q.ratingMax ?? 5;
      const text = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
      if (!text) return none();
      const n = Number(text);
      if (!Number.isInteger(n) || n < ratingMin(max) || n > max) return { ok: false, error: `Choose a number from ${ratingMin(max)} to ${max}.` };
      return { ok: true, value: { rating: n, max } };
    }
    case "file": {
      const files = Array.isArray(raw) ? (raw as unknown[]).filter(isStoredFile) : [];
      if (files.length === 0) return none();
      if (files.length > (q.maxFiles ?? 1)) return { ok: false, error: `Up to ${q.maxFiles ?? 1} ${(q.maxFiles ?? 1) === 1 ? "file" : "files"}.` };
      if (files.some((f) => f.bytes > FILE_MAX_BYTES)) return { ok: false, error: `Each file must be ${FILE_MAX_MB} MB or less.` };
      const mimes = (q.fileTypes ?? FILE_DEFAULTS.fileTypes).flatMap((t) => FILE_TYPE_ACCEPT[t].mime);
      if (files.some((f) => !mimes.includes(f.type))) return { ok: false, error: `Upload ${fileTypesPhrase(q.fileTypes ?? FILE_DEFAULTS.fileTypes)} only.` };
      return { ok: true, value: { files: files.map((f) => ({ key: f.key, name: f.name, bytes: f.bytes, type: f.type })) } };
    }
  }
}

function isStoredFile(v: unknown): v is StoredFile {
  if (!v || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return typeof f.key === "string" && typeof f.name === "string" && typeof f.bytes === "number" && typeof f.type === "string";
}

/**
 * Check every answer to a form. `questions` are the form's CURRENT questions
 * (archived ones are not asked, so they are not passed). Keys in `raw` that
 * name no question are ignored.
 */
export function validateAnswers(
  questions: readonly FormQuestion[],
  raw: Readonly<Record<string, RawAnswer>>,
): { snapshots: AnswerSnapshot[]; errors: Record<string, string> } {
  const snapshots: AnswerSnapshot[] = [];
  const errors: Record<string, string> = {};
  for (const q of questions) {
    const r = answerFor(q, raw[q.id]);
    if (!r.ok) errors[q.id] = r.error;
    else if (r.value) snapshots.push(snapshotAnswer(q, r.value));
  }
  return { snapshots, errors };
}

/** Freeze the question as it stands into its answer. */
export function snapshotAnswer(q: Pick<FormQuestion, "id" | "position" | "label" | "kind">, value: AnswerValue): AnswerSnapshot {
  return { questionId: q.id, position: q.position, label: q.label, kind: q.kind, value: structuredClone(value) };
}

/** An answer as one line of text, for a list, an email or a spreadsheet cell. */
export function answerText(value: AnswerValue): string {
  if ("text" in value) return value.text;
  if ("choices" in value) return value.choices.map((c) => c.label).join(", ");
  if ("yes" in value) return value.yes ? "Yes" : "No";
  if ("rating" in value) return String(value.rating);
  return value.files.map((f) => f.name).join(", ");
}

// ── Labels on the public form ────────────────────────────────────────────────

/** "PDF", "PDF or Word", "PDF, Word or image". */
export function fileTypesPhrase(types: readonly FileType[]): string {
  const names = types.map((t, i) => (i === 0 ? FILE_TYPE_LABELS[t] : FILE_TYPE_LABELS[t].replace(/^Image$/, "image")));
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * The limit a file question enforces, written into its label the house way
 * (docs/copy-style.md: "a hard limit the field enforces, written INTO the
 * label"). "PDF or Word, up to 30 MB"; "up to 3 files, PDF or image, 30 MB each".
 */
export function fileLimitNote(q: Pick<FormQuestion, "fileTypes" | "maxFiles">): string {
  const types = fileTypesPhrase(q.fileTypes ?? FILE_DEFAULTS.fileTypes);
  const n = q.maxFiles ?? 1;
  return n === 1 ? `${types}, up to ${FILE_MAX_MB} MB` : `up to ${n} files, ${types}, ${FILE_MAX_MB} MB each`;
}

/**
 * WHICH QUESTIONS A FORM MARKS (ds/components.html, Forms, "Required
 * marking"): the required ones, with the "Required" tag, unless most of the
 * form is required, when it marks the optional ones "(optional)" instead and
 * says so once above the form (`OPTIONAL_MARKED_NOTE`). Counted over the
 * questions this reader is shown, the host's fixed ones included, so a member
 * (who is not asked their name) and a guest each get the rule for their form.
 */
export type RequirementMark = "required" | "optional";

export function requirementMark(shown: readonly { required: boolean }[]): RequirementMark {
  const required = shown.filter((q) => q.required).length;
  return required * 2 > shown.length ? "optional" : "required";
}

export const OPTIONAL_MARKED_NOTE = "Every question needs an answer unless marked optional.";

import {
  answerField,
  FILE_DEFAULTS,
  FILE_TYPE_ACCEPT,
  fileLimitNote,
  OPTIONAL_MARKED_NOTE,
  ratingMarks,
  type FixedQuestion,
  type FormQuestion,
  type QuestionKind,
  type RequirementMark,
} from "../../lib/forms";
import { fileDropRef } from "../../lib/file-drop";

/**
 * A FORM'S QUESTIONS, DRAWN ONCE — for the public form (PR 2 of
 * docs/conference-proposals.md, rendered on the server by Astro) and for the
 * builder's preview in the admin, which is why the preview is the public form
 * rather than a picture of it.
 *
 * 🛑 NO STATE, NO HOOKS. Every control is a plain input with a real `name`, so
 * the form posts with scripting off and Astro can render it without an island.
 * A host's fixed questions post under their own key; the form's questions post
 * as `q_<question id>`.
 *
 * The question reads as a sentence (`text-body`), as on the equality survey,
 * not as a mono kicker: these are questions, and several run to a line or two.
 * A required question carries the "Required" tag (ds/components.html, Forms),
 * unless most of the form is required: then the optional ones say "(optional)"
 * and the host prints `OptionalMarkedNote` once above the form
 * (`requirementMark` in lib/forms.ts decides which). A file question's limit is
 * written into its label, which docs/copy-style.md allows and nothing else is.
 */

type Shown = {
  name: string;
  kind: QuestionKind;
  label: string;
  required: boolean;
  choices: { id: string; label: string }[];
  note?: string;
  inputType?: "email";
  autoComplete?: string;
  accept?: string;
  multiple?: boolean;
  /** A rating's marks, lowest first. */
  marks?: number[];
  /** Required, though the browser is not told so (`browserRequired`). */
  displayRequired?: boolean;
};

/** lib/forms.ts holds the rule, so a reader of the post names fields the same way. */
export const answerName = answerField;

function fromFixed(f: FixedQuestion): Shown {
  return { name: f.key, kind: f.kind, label: f.label, required: f.required, choices: f.choices ?? [], inputType: f.inputType, autoComplete: f.autoComplete };
}

function fromQuestion(q: FormQuestion, prefix = ""): Shown {
  const file = q.kind === "file";
  return {
    name: `${prefix}${answerName(q.id)}`,
    kind: q.kind,
    label: q.label,
    required: q.required,
    choices: q.choices,
    note: file ? fileLimitNote(q) : undefined,
    accept: file ? (q.fileTypes ?? FILE_DEFAULTS.fileTypes).flatMap((t) => FILE_TYPE_ACCEPT[t].ext).join(",") : undefined,
    multiple: file && (q.maxFiles ?? 1) > 1,
    marks: q.kind === "rating" ? ratingMarks(q.ratingMax ?? 5) : undefined,
  };
}

function Label({ q, mark }: { q: Shown; mark: RequirementMark }) {
  return (
    <>
      <span className="text-body">{q.label}</span>
      {mark === "optional" && !(q.required || q.displayRequired) && <span className="text-body text-foreground-muted"> (optional)</span>}
      {q.note && <span className="text-caption text-foreground-muted">{` · ${q.note}`}</span>}
      {/* Hidden from the accessibility tree where the control carries
          `required` itself. A checkbox group's inputs cannot, so its legend's
          tag is how a screen reader hears the requirement. */}
      {mark === "required" && (q.required || q.displayRequired) && (
        <span className="tag tag-req ml-2" aria-hidden={q.kind === "several_choices" || q.displayRequired ? undefined : true}>
          Required
        </span>
      )}
    </>
  );
}

/** Said once above a form whose optional questions are the ones marked. */
export function OptionalMarkedNote() {
  return <p className="text-small text-foreground-muted">{OPTIONAL_MARKED_NOTE}</p>;
}

function Field({ q: shown, id, error, disabled, mark, browserRequired }: { q: Shown; id: string; error?: string; disabled?: boolean; mark: RequirementMark; browserRequired: boolean }) {
  // The browser's own check is left off where the question may be hidden (a
  // session the person did not tick): a hidden required control blocks the
  // post. The server applies the requirement either way.
  const q = browserRequired ? shown : { ...shown, required: false, displayRequired: shown.required };
  const errId = error ? `${id}-error` : undefined;
  const err = error ? (
    <p id={errId} className="mt-1.5 text-caption text-danger">
      {error}
    </p>
  ) : null;

  if (q.kind === "rating") {
    // A row of numbered boxes, each a real radio, so the form posts with
    // scripting off. Eleven fit a phone's width at 44 px less the gaps, so
    // the row wraps rather than scrolls.
    return (
      <fieldset className="border-0 p-0" aria-describedby={errId} data-question={q.name}>
        <legend className="px-0">
          <Label q={q} mark={mark} />
        </legend>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {(q.marks ?? []).map((n) => (
            <label key={n} className="rating-mark">
              <input type="radio" name={q.name} value={String(n)} className="sr-only" disabled={disabled} required={q.required} />
              <span>{n}</span>
            </label>
          ))}
        </div>
        {err}
      </fieldset>
    );
  }

  if (q.kind === "one_choice" || q.kind === "several_choices" || q.kind === "yes_no") {
    const options = q.kind === "yes_no" ? [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] : q.choices;
    const type = q.kind === "several_choices" ? "checkbox" : "radio";
    return (
      <fieldset className="border-0 p-0" aria-describedby={errId} data-question={q.name}>
        <legend className="px-0">
          <Label q={q} mark={mark} />
        </legend>
        <div className={`mt-2.5 flex ${q.kind === "yes_no" ? "flex-row gap-6" : "flex-col gap-2"}`}>
          {options.map((o) => (
            <label key={o.id} className="flex items-start gap-2.5 text-small leading-snug">
              <input type={type} name={q.name} value={o.id} className="mt-1" disabled={disabled} required={q.required && type === "radio"} />
              <span>{o.label}</span>
            </label>
          ))}
        </div>
        {err}
      </fieldset>
    );
  }

  const common = {
    id,
    name: q.name,
    disabled,
    required: q.required,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": errId,
  };

  return (
    <div className="flex flex-col gap-1.5" data-question={q.name}>
      <label htmlFor={id}>
        <Label q={q} mark={mark} />
      </label>
      {q.kind === "long_text" ? (
        <textarea {...common} rows={5} className="field min-h-[120px]" />
      ) : q.kind === "file" ? (
        // A ref, not a hook: the box is wired when the island mounts it.
        <div data-file-drop ref={fileDropRef} className="file-drop p-2.5">
          <input
            {...common}
            type="file"
            accept={q.accept}
            multiple={q.multiple}
            className="max-w-full text-caption text-foreground-muted file:mr-2 file:cursor-pointer file:rounded file:border file:border-border file:bg-surface file:px-2.5 file:py-1 file:text-caption file:text-foreground"
          />
        </div>
      ) : (
        <input {...common} type={q.inputType ?? "text"} autoComplete={q.autoComplete} className="field" />
      )}
      {err}
    </div>
  );
}

export function FormFields({
  fixed = [],
  questions,
  idPrefix = "form",
  errors = {},
  disabled = false,
  mark = "required",
  namePrefix = "",
  browserRequired = true,
}: {
  /** The host's own questions, drawn first. */
  fixed?: readonly FixedQuestion[];
  /** The form's current questions, in order. */
  questions: readonly FormQuestion[];
  /** Keeps ids unique when two forms share a page (the builder and its preview). */
  idPrefix?: string;
  /** Keyed by the field's `name`. */
  errors?: Readonly<Record<string, string>>;
  disabled?: boolean;
  /** Which questions carry a mark: `requirementMark` over the WHOLE form the
   *  reader sees, since a host may draw it in more than one call. */
  mark?: RequirementMark;
  /** Before every question's name: a session's copy of the per-session
   *  questions posts as `s_<session>_q_<question>`. */
  namePrefix?: string;
  /** Off for questions that may be hidden when the form is sent. */
  browserRequired?: boolean;
}) {
  const shown = [...fixed.map(fromFixed), ...questions.map((q) => fromQuestion(q, namePrefix))];
  return (
    <div className="flex flex-col gap-6">
      {shown.map((q) => (
        <Field key={q.name} q={q} id={`${idPrefix}-${q.name}`} error={errors[q.name]} disabled={disabled} mark={mark} browserRequired={browserRequired} />
      ))}
    </div>
  );
}

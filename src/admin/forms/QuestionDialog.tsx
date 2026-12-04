import { useEffect, useRef, useState, type RefObject } from "react";

import {
  FILE_DEFAULTS,
  FILE_LIMITS,
  FILE_TYPE_LABELS,
  FILE_TYPES,
  isChoiceKind,
  KIND_LABELS,
  kindLocked,
  newChoiceId,
  QUESTION_KINDS,
  RATING_MAXES,
  RATING_SCALE_LABELS,
  type BuilderQuestion,
  type RatingMax,
  type FileType,
  type QuestionInput,
  type QuestionKind,
} from "../../lib/forms";
import { Dialog } from "../Dialog";
import { inputCls, lbl } from "../field-styles";
import { ReorderableList } from "../ReorderableList";

/** What the dialog edits: a question's fields, with every option keyed so the
 *  reorderable list can follow it. */
type Draft = {
  kind: QuestionKind;
  label: string;
  required: boolean;
  choices: { id: string; label: string }[];
  fileTypes: FileType[];
  maxFiles: string;
  ratingMax: RatingMax;
  perSession: boolean;
};

const blankChoices = () => [
  { id: newChoiceId(), label: "" },
  { id: newChoiceId(), label: "" },
];

export function draftFor(q: BuilderQuestion | null, kind: QuestionKind): Draft {
  if (!q) {
    return {
      kind,
      label: "",
      required: false,
      choices: isChoiceKind(kind) ? blankChoices() : [],
      fileTypes: [...FILE_DEFAULTS.fileTypes],
      maxFiles: String(FILE_DEFAULTS.maxFiles),
      ratingMax: 5,
      perSession: false,
    };
  }
  return {
    kind: q.kind,
    label: q.label,
    required: q.required,
    choices: q.choices.map((c) => ({ ...c })),
    fileTypes: q.fileTypes ?? [...FILE_DEFAULTS.fileTypes],
    maxFiles: String(q.maxFiles ?? FILE_DEFAULTS.maxFiles),
    ratingMax: q.ratingMax ?? 5,
    perSession: q.perSession,
  };
}

export function inputFor(d: Draft): QuestionInput {
  return {
    kind: d.kind,
    label: d.label,
    required: d.required,
    choices: isChoiceKind(d.kind) ? d.choices : [],
    fileTypes: d.kind === "file" ? d.fileTypes : null,
    maxFiles: d.kind === "file" ? Number(d.maxFiles) : null,
    ratingMax: d.kind === "rating" ? d.ratingMax : null,
    perSession: d.perSession,
  };
}

/**
 * ONE QUESTION, ADDED OR CHANGED. A dialog rather than editing in the row: the
 * list stays a list you can scan and reorder, and nothing is saved until Save,
 * so a half-written question never reaches the form.
 *
 * 🛑 NO SENTENCE UNDER ANY CONTROL (docs/copy-style.md). The one fact the dialog
 * states is the answer count, as its consequence line, because it is why the
 * kind is shown as text rather than offered as a choice.
 */
export function QuestionDialog({
  open,
  question,
  kind,
  kinds = QUESTION_KINDS,
  perSession = false,
  onClose,
  onSave,
  returnFocusRef,
}: {
  open: boolean;
  /** The question being changed, or null for a new one. */
  question: BuilderQuestion | null;
  /** A new question's kind (the Add button that opened it). */
  kind: QuestionKind;
  /** The kinds the Kind menu offers (the host's). */
  kinds?: readonly QuestionKind[];
  /** Offer "For each session": the host has sessions (event feedback). */
  perSession?: boolean;
  onClose: () => void;
  /** Resolves when saved; rejects with the server's refusal, shown in the dialog. */
  onSave: (input: QuestionInput) => Promise<void>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const [d, setD] = useState<Draft>(() => draftFor(question, kind));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const focusChoice = useRef<string | null>(null);

  // A fresh draft each time the dialog opens, from the question as it now is.
  useEffect(() => {
    if (!open) return;
    setD(draftFor(question, kind));
    setError(null);
    setBusy(false);
  }, [open, question, kind]);

  // Put the caret in an option that has just been added.
  useEffect(() => {
    const id = focusChoice.current;
    if (!id) return;
    focusChoice.current = null;
    document.getElementById(`choice-${id}`)?.focus();
  });

  const answers = question?.answerCount ?? 0;
  const locked = question !== null && kindLocked(answers);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(inputFor(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the question.");
      setBusy(false);
    }
  };

  const setChoice = (id: string, label: string) => setD((x) => ({ ...x, choices: x.choices.map((c) => (c.id === id ? { ...c, label } : c)) }));
  const addChoiceAfter = (index: number) => {
    const id = newChoiceId();
    focusChoice.current = id;
    setD((x) => ({ ...x, choices: [...x.choices.slice(0, index + 1), { id, label: "" }, ...x.choices.slice(index + 1)] }));
  };
  const removeChoice = (id: string) => setD((x) => ({ ...x, choices: x.choices.filter((c) => c.id !== id) }));

  const changeKind = (k: QuestionKind) =>
    setD((x) => ({ ...x, kind: k, choices: isChoiceKind(k) && x.choices.length === 0 ? blankChoices() : x.choices }));

  const toggleType = (t: FileType) =>
    setD((x) => ({ ...x, fileTypes: x.fileTypes.includes(t) ? x.fileTypes.filter((y) => y !== t) : [...x.fileTypes, t] }));

  const count = answers === 1 ? "1 answer" : `${answers} answers`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={question ? "Edit question" : "Add a question"}
      consequence={answers > 0 ? `It has ${count} so far.` : undefined}
      size="inventory"
      returnFocusRef={returnFocusRef}
      actions={
        <>
          <button type="submit" form="question-form" className="btn btn-primary btn-sm" disabled={busy}>
            {busy ? "Saving…" : question ? "Save question" : "Add question"}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            {question ? "Leave it as it is" : "Don’t add it"}
          </button>
        </>
      }
    >
      <form
        id="question-form"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void save();
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Question</span>
          <textarea
            rows={2}
            value={d.label}
            onChange={(e) => setD((x) => ({ ...x, label: e.target.value }))}
            // A question is one line of text. Enter saves, as it would in a
            // single-line field; the box is two rows only so a long one is readable.
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            className={`${inputCls} h-auto resize-y py-2`}
          />
        </label>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
          {locked ? (
            <div className="flex flex-col gap-1.5">
              <span className={lbl}>Kind</span>
              <span className="py-1.5 text-ui-sm">
                {KIND_LABELS[d.kind]}
              </span>
            </div>
          ) : (
            <label className="flex flex-col gap-1.5">
              <span className={lbl}>Kind</span>
              <select value={d.kind} onChange={(e) => changeKind(e.target.value as QuestionKind)} className={`${inputCls} w-auto`}>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 py-2 text-ui-sm">
            <input type="checkbox" checked={d.required} onChange={(e) => setD((x) => ({ ...x, required: e.target.checked }))} />
            Required
          </label>
          {perSession && (
            <label className="flex items-center gap-2 py-2 text-ui-sm">
              <input type="checkbox" checked={d.perSession} onChange={(e) => setD((x) => ({ ...x, perSession: e.target.checked }))} />
              For each session
            </label>
          )}
        </div>

        {isChoiceKind(d.kind) && (
          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className={`${lbl} mb-1.5`}>Options</legend>
            <div className="flex flex-col gap-1.5">
              <ReorderableList
                items={d.choices}
                keyOf={(c) => c.id}
                nameOf={(c) => c.label || "the empty option"}
                onReorder={(next) => setD((x) => ({ ...x, choices: next }))}
                rowAs="div"
                rowClassName="flex items-center gap-1.5"
              >
                {(c, ctl) => (
                  <>
                    {ctl.grip}
                    <input
                      id={`choice-${c.id}`}
                      value={c.label}
                      aria-label={`Option ${ctl.index + 1}`}
                      onChange={(e) => setChoice(c.id, e.target.value)}
                      onKeyDown={(e) => {
                        // Enter starts the next option, as every form builder does.
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addChoiceAfter(ctl.index);
                        }
                      }}
                      className={`${inputCls} min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      onClick={() => removeChoice(c.id)}
                      aria-label={`Remove option ${ctl.index + 1}${c.label ? `, ${c.label}` : ""}`}
                      className="btn btn-ghost inline-flex items-center justify-center px-2 py-1 text-ui-sm min-w-11 pointer-fine:min-w-auto"
                    >
                      ×
                    </button>
                  </>
                )}
              </ReorderableList>
            </div>
            <div>
              <button type="button" onClick={() => addChoiceAfter(d.choices.length - 1)} className="btn btn-ghost btn-sm mt-1">
                + Add an option
              </button>
            </div>
          </fieldset>
        )}

        {d.kind === "rating" && (
          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className={`${lbl} mb-1.5`}>Scale</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {RATING_MAXES.map((m) => (
                <label key={m} className="flex items-center gap-2 text-ui-sm">
                  <input type="radio" name="rating-scale" checked={d.ratingMax === m} onChange={() => setD((x) => ({ ...x, ratingMax: m }))} />
                  {RATING_SCALE_LABELS[m]}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {d.kind === "file" && (
          <div className="flex flex-col gap-4">
            <fieldset className="flex flex-col gap-1.5 border-0 p-0">
              <legend className={`${lbl} mb-1.5`}>File types</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {FILE_TYPES.map((t) => (
                  <label key={t} className="flex items-center gap-2 text-ui-sm">
                    <input type="checkbox" checked={d.fileTypes.includes(t)} onChange={() => toggleType(t)} />
                    {FILE_TYPE_LABELS[t]}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="flex flex-col gap-1.5">
              <span className={lbl}>Number of files · up to {FILE_LIMITS.maxFiles}</span>
              <input
                type="number"
                min={1}
                max={FILE_LIMITS.maxFiles}
                value={d.maxFiles}
                onChange={(e) => setD((x) => ({ ...x, maxFiles: e.target.value }))}
                className={`${inputCls} w-24`}
              />
            </label>
          </div>
        )}

        {error && (
          <p role="alert" className="text-ui-sm text-danger">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}

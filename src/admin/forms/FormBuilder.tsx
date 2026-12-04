import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { FormFields, OptionalMarkedNote } from "../../components/forms/FormFields";
import {
  fileLimitNote,
  isChoiceKind,
  KIND_LABELS,
  QUESTION_KINDS,
  RATING_SCALE_LABELS,
  requirementMark,
  type BuilderForm,
  type BuilderQuestion,
  type FixedQuestion,
  type QuestionInput,
  type QuestionKind,
} from "../../lib/forms";
import { api } from "../apiFetch";
import { RecRegion } from "../record/parts";
import { ReorderableList } from "../ReorderableList";
import { useConfirm } from "../useConfirm";
import { QuestionDialog } from "./QuestionDialog";


/**
 * THE FORM BUILDER — a general part (docs/conference-proposals.md, decision 1).
 * A host mounts it with its form, its own fixed questions and what it calls one
 * set of answers; nothing in here knows about conferences.
 *
 * 🛑 EVERY ACT SAVES AS IT HAPPENS, like the other list that is the order
 * (the top menu). Adding and changing a question goes through
 * a dialog with its own Save; reordering sends the whole order on each drop;
 * removing asks first. There is no "Save form" to forget.
 *
 * 🛑 THE FIXED ROWS ARE THE HOST'S, drawn locked at the top so the organisers
 * see everything the form asks. They cannot move and have no controls.
 *
 * 🛑 THE PREVIEW IS ON THE PAGE, UNDER THE QUESTIONS: the questions and the
 * form they make are one place. It redraws as each question is saved, and the
 * host puts its link to the live form in the preview's heading.
 */
export function FormBuilder({
  formId,
  ensureForm,
  fixedRows = [],
  fixedQuestions = [],
  previewTitle,
  previewAction,
  submitLabel = "Send",
  kinds = QUESTION_KINDS,
  perSession = false,
  onChange,
  optionalNote = true,
}: {
  /** Null until the host has a form. */
  formId: string | null;
  /** Make the host's form; called when the first question is added. */
  ensureForm: () => Promise<string>;
  /** The host's own questions, as the list names them. */
  fixedRows?: { label: string; detail: string }[];
  /** The same questions as the public form draws them, for the preview. */
  fixedQuestions?: readonly FixedQuestion[];
  /** The public form's heading, shown at the top of the preview. */
  previewTitle: string;
  /** Beside the preview's heading: the host's link to the live form. */
  previewAction?: ReactNode;
  submitLabel?: string;
  /** The kinds this host's form may ask: every kind unless it says otherwise
   *  (a feedback form takes no files). */
  kinds?: readonly QuestionKind[];
  /** Questions may be asked "For each session" (event feedback). */
  perSession?: boolean;
  /** Told the form each time it loads or changes, so the host can follow the
   *  question count without asking the server again. */
  onChange?: (form: BuilderForm) => void;
  /** Say above the preview that unmarked questions need an answer (the host's public form does). */
  optionalNote?: boolean;
}) {
  const [form, setForm] = useState<BuilderForm | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ question: BuilderQuestion | null; kind: QuestionKind } | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const openerRef = useRef<HTMLElement | null>(null);
  const addHeadingId = useId();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (form) onChangeRef.current?.(form);
  }, [form]);

  const load = useCallback(async () => {
    if (!formId) return;
    try {
      const { form: f } = await api<{ form: BuilderForm }>("GET", `/api/forms/${formId}`);
      setForm(f);
      setLoadError(null);
    } catch (e) {
      setLoadError(`Couldn’t load the questions: ${e instanceof Error ? e.message : "no response"}`);
    }
  }, [formId]);

  useEffect(() => {
    void load();
  }, [load]);

  const questions = form?.questions ?? [];

  const openEditor = (question: BuilderQuestion | null, kind: QuestionKind, opener: HTMLElement) => {
    openerRef.current = opener;
    setEditing({ question, kind });
  };

  const save = async (input: QuestionInput) => {
    if (!editing) return;
    if (editing.question && form) {
      const { form: f } = await api<{ form: BuilderForm }>("PATCH", `/api/forms/${form.id}/questions/${editing.question.id}`, input);
      setForm(f);
    } else {
      const id = form?.id ?? formId ?? (await ensureForm());
      const { form: f } = await api<{ form: BuilderForm }>("POST", `/api/forms/${id}/questions`, input);
      setForm(f);
    }
    setEditing(null);
  };

  // The whole order, once per drop (ReorderableList). Returning the promise is
  // what lets the list hold the new order until the save lands.
  const reorder = async (next: BuilderQuestion[]) => {
    if (!form) return;
    setError(null);
    try {
      const { form: f } = await api<{ form: BuilderForm }>("PUT", `/api/forms/${form.id}/questions`, { ids: next.map((q) => q.id) });
      setForm(f);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the order.");
      throw e;
    }
  };

  const remove = async (q: BuilderQuestion) => {
    if (!form) return;
    const ok = await confirm({
      title: `Remove “${q.label}”`,
      facts: q.answerCount > 0 ? [q.answerCount === 1 ? "1 answer so far" : `${q.answerCount} answers so far`, "Their answers stay"] : [],
      confirmLabel: "Remove the question",
      cancelLabel: "Keep it",
    });
    if (!ok) return;
    setError(null);
    try {
      const r = await api<{ form: BuilderForm }>("DELETE", `/api/forms/${form.id}/questions/${q.id}`);
      setForm(r.form);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t remove the question.");
    }
  };

  // Kind, then the two facts that change what editing it means, then the
  // options last, because they are the part a narrow row may cut short.
  const meta = (q: BuilderQuestion): string => {
    const parts: string[] = [KIND_LABELS[q.kind]];
    if (q.required) parts.push("Required");
    if (q.perSession) parts.push("For each session");
    if (q.answerCount > 0) parts.push(q.answerCount === 1 ? "1 answer" : `${q.answerCount} answers`);
    if (isChoiceKind(q.kind)) parts.push(q.choices.map((c) => c.label).join(", "));
    if (q.kind === "rating") parts.push(RATING_SCALE_LABELS[q.ratingMax ?? 5]);
    if (q.kind === "file") parts.push(fileLimitNote(q));
    return parts.join(" · ");
  };

  // One grid for the fixed rows and the form's, so the columns line up down the
  // whole list: the grip's column, the question, and its controls (which drop
  // under the question on a phone).
  const row = "grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2.5 last:border-0 sm:grid-cols-[auto_minmax(0,1fr)_auto]";
  // A fixed row has no controls to drop, and its tag is short enough to stay
  // beside the question at any width.
  const fixedRow = "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-border px-3 py-2.5 last:border-0";
  const gripSpace = <span aria-hidden className="block w-11 pointer-fine:w-6" />;
  // The preview marks its questions as the public form will.
  const previewMark = requirementMark([...fixedQuestions, ...questions]);

  return (
    <div>
      <RecRegion title="Questions" />

      {loadError && <p className="mb-3 text-ui-sm text-danger">{loadError}</p>}

      <div className="overflow-hidden rounded border border-border">
        {fixedRows.map((f) => (
          <div key={f.label} className={`${fixedRow} bg-recessed`}>
            {gripSpace}
            <div className="min-w-0">
              <div className="text-ui-sm font-medium text-foreground">{f.label}</div>
              <div className="mono text-ui-xs text-foreground-subtle">{f.detail}</div>
            </div>
            <span className="tag whitespace-nowrap">Always asked</span>
          </div>
        ))}
        <ReorderableList items={questions} keyOf={(q) => q.id} nameOf={(q) => q.label} onReorder={reorder} rowAs="div" rowClassName={`${row} bg-surface`} rowAttrs={(q) => ({ "data-question-row": q.id })}>
          {(q, ctl) => (
            <>
              <span className="flex w-11 items-center justify-center pointer-fine:w-6">{ctl.grip}</span>
              <div className="min-w-0">
                <div className="text-ui-sm font-medium text-foreground">{q.label}</div>
                <div className="mono truncate text-ui-xs text-foreground-subtle">{meta(q)}</div>
              </div>
              <div className="col-start-2 flex flex-wrap items-center gap-1 sm:col-start-auto sm:justify-end">
                {ctl.arrows}
                <button type="button" className="btn btn-ghost btn-sm" aria-label={`Edit ${q.label}`} onClick={(e) => openEditor(q, q.kind, e.currentTarget)}>
                  Edit
                </button>
                <button type="button" className="btn btn-ghost btn-sm text-primary" aria-label={`Remove ${q.label}`} onClick={() => void remove(q)}>
                  Remove
                </button>
              </div>
            </>
          )}
        </ReorderableList>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-ui-sm text-danger">
          {error}
        </p>
      )}

      {/* A heading, not an aria-label alone: a row of
          "+ Short text", "+ Choose one" reads as six things to do until it
          says it is one act with six starting points. */}
      <div className="mt-5" role="group" aria-labelledby={addHeadingId}>
        <h3 id={addHeadingId} className="mb-2 font-sans text-ui-sm font-medium text-foreground">
          Add a question
        </h3>
        <div className="flex flex-wrap gap-1.5">
          {kinds.map((k) => (
            <button key={k} type="button" className="btn btn-ghost btn-sm" onClick={(e) => openEditor(null, k, e.currentTarget)}>
              + {KIND_LABELS[k]}
            </button>
          ))}
        </div>
      </div>

      <QuestionDialog
        open={editing !== null}
        question={editing?.question ?? null}
        kind={editing?.kind ?? "short_text"}
        kinds={kinds}
        perSession={perSession}
        onClose={() => setEditing(null)}
        onSave={save}
        returnFocusRef={openerRef}
      />

      <section className="mt-10">
        <RecRegion title="Preview" action={previewAction} />
        <form aria-label={`Preview: ${previewTitle}`} onSubmit={(e) => e.preventDefault()} className="flex flex-col gap-6 rounded border border-border bg-surface p-6 max-sm:p-4">
          <h3 className="font-serif text-lede">{previewTitle}</h3>
          {optionalNote && previewMark === "optional" && <OptionalMarkedNote />}
          <FormFields fixed={fixedQuestions} questions={questions} idPrefix="preview" mark={previewMark} />
          <div>
            <button type="submit" className="btn btn-primary" disabled>
              {submitLabel}
            </button>
          </div>
        </form>
      </section>

      {confirmDialog}
    </div>
  );
}

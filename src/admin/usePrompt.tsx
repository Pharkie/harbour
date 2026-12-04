import { useCallback, useId, useRef, useState, type ReactNode } from "react";

import { Dialog } from "./Dialog";
import { inputCls, lbl } from "./field-styles";
import { LoadError } from "./useLoad";

/**
 * The admin asking for ONE value, in Harbour's own dialog. `useConfirm`'s
 * sibling: that one asks a question with two answers, this one asks for a
 * string.
 *
 * 🛑 NEVER `window.prompt`. A native prompt has no focus trap, no Escape
 * handling and no styling; its buttons say OK and Cancel whatever was asked;
 * and its field carries no label at all, so the question is a sentence a
 * screen reader reads once and the field has no name.
 *
 * 🛑 AND VALIDATION HAPPENS IN HERE, WHICH IS THE POINT. A native prompt closes
 * before the caller can look at what was typed, so a refusal means typing the
 * whole value again from nothing. `validate` runs while the dialog is still
 * open: the refusal renders beside the field, the value the writer typed is
 * still in it, and they fix the two characters that were wrong.
 *
 * 🛑 IT IS A PROMISE, like `useConfirm`, and for the same reason — a Dialog
 * cannot block the thread. `await prompt(…)` resolves to the trimmed string, or
 * to `null` for every way out (Escape, the backdrop, the way-out button). So a
 * caller tests `=== null` for "they backed out", not falsiness: an empty string
 * is a value a caller may legitimately be given.
 *
 * The copy rules are docs/copy-style.md: the title NAMES the act, the field's
 * label names the field, and the button says what it does. Nothing under the
 * field but the error, and the error names the mistake.
 */
export type PromptRequest = {
  /** The act, named. "Save as template", "Add a link". */
  title: string;
  /** The one line under the title, where the act has a consequence in a line.
   *  Usually absent — a prompt is a field with a label, and the label is the
   *  question. */
  consequence?: ReactNode;
  /** The field's own label. Sentence case, short, no trailing colon: it is a
   *  label, not a sentence. */
  label: string;
  /** What the field starts with. Selected on open, so typing replaces it — the
   *  behaviour `window.prompt` had, and what makes an existing link address
   *  editable rather than a thing to delete first. */
  initialValue?: string;
  /** The confirming button. What it DOES: "Save the template", "Add the link".
   *  Never "OK". */
  submitLabel: string;
  /** The way out, required: what staying means ("Don't add it", "Leave it as
   *  it is"). Never a bare "Cancel" (docs/design-source/ds/patterns.html,
   *  "Destructive confirmation"). */
  cancelLabel: string;
  /** Refuse a value: return the message, or `null` to accept. Runs on the
   *  TRIMMED value, which is also what the promise resolves to. */
  validate?: (value: string) => string | null;
};

/**
 * `const { prompt, promptDialog } = usePrompt();` — await `prompt(...)` for the
 * value, and render `{promptDialog}` anywhere in the component's tree.
 *
 * One per component, like `useConfirm`: two questions cannot be on screen at
 * once, and a single hook keeps the markup in one place.
 */
export function usePrompt() {
  const [pending, setPending] = useState<{ req: PromptRequest; resolve: (value: string | null) => void } | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  /** True from the moment a question opens until the field first takes focus,
   *  so the prefilled value is SELECTED on open and not re-selected every time
   *  the writer clicks back into the box to place a caret. */
  const freshRef = useRef(false);
  const errorId = useId();

  const prompt = useCallback((req: PromptRequest): Promise<string | null> => {
    setValue(req.initialValue ?? "");
    setError(null);
    freshRef.current = true;
    return new Promise<string | null>((resolve) => setPending({ req, resolve }));
  }, []);

  /** Every route out that is not the button — Escape, the backdrop, the way
   *  out — lands here, so nothing leaves the promise unresolved with the dialog
   *  gone. */
  const cancel = () => {
    pending?.resolve(null);
    setPending(null);
  };

  const submit = () => {
    if (!pending) return;
    const trimmed = value.trim();
    const refusal = pending.req.validate?.(trimmed) ?? null;
    if (refusal) {
      // Refused, and the dialog STAYS with the value in it. The message is
      // `role="alert"`, so it is announced as well as drawn.
      setError(refusal);
      fieldRef.current?.focus();
      return;
    }
    pending.resolve(trimmed);
    setPending(null);
  };

  const req = pending?.req;

  const promptDialog = (
    <Dialog
      open={pending !== null}
      onClose={cancel}
      title={req?.title ?? ""}
      consequence={req?.consequence}
      size="confirm"
      // The FIELD, never a button: a one-field dialog is opened in order to
      // type into it. Dialog's own fallback would find this field anyway
      // (`fallbackFocus`); it is named here because the field is this dialog's
      // whole content and reading the prop should not require trusting a
      // default.
      initialFocusRef={fieldRef}
      actions={
        <>
          <button type="button" className="btn btn-primary" onClick={submit}>
            {req?.submitLabel ?? ""}
          </button>
          <button type="button" className="btn btn-ghost" onClick={cancel}>
            {req?.cancelLabel ?? ""}
          </button>
        </>
      }
    >
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>{req?.label ?? ""}</span>
        <input
          ref={fieldRef}
          className={inputCls}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          // Return submits. A dialog whose whole content is one field and whose
          // field is where focus lands is a form in everything but the tag, and
          // reaching for the mouse to finish typing a name is the kind of thing
          // a native prompt did not make anybody do.
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            submit();
          }}
          onFocus={(e) => {
            if (!freshRef.current) return;
            freshRef.current = false;
            e.currentTarget.select();
          }}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        />
        {/* Beside the field it is about, not in a toolbar above it and not in a
            second native box. It survives until the next press, so it is still
            readable while the address is being corrected. */}
        <LoadError id={errorId} message={error} />
      </label>
    </Dialog>
  );

  return { prompt, promptDialog };
}

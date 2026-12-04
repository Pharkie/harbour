import { useCallback, useRef, useState, type ReactNode } from "react";

import { Dialog, Facts } from "./Dialog";
import { inputCls } from "./field-styles";

/**
 * The admin's confirmation, in Harbour's own dialog.
 *
 * 🛑 NEVER `window.confirm`, least of all before an act nothing undoes — a bulk
 * delete of articles, their galleys and their DOI records; a merge of member
 * records. A native box has no focus trap, no Escape handling and no styling,
 * and its two buttons say "OK" and "Cancel", which is the browser's vocabulary
 * rather than an answer to the question above them. It also swallows the
 * newlines the copy was written with.
 *
 * 🛑 SO IT IS A PROMISE. `window.confirm` blocks the thread and hands back a
 * boolean; a Dialog cannot, so every caller awaits. Two consequences worth
 * knowing before you use it:
 *
 *  - **The act after it must be async.** A handler awaits and returns early on
 *    a `false`. Where the control is a `<select>` or a checkbox, the DOM has
 *    ALREADY moved by the time the answer comes back — put it back yourself on
 *    a `false` (ArticleDetail's Issue picker is the worked example).
 *  - **A guard opened from inside another Dialog closes it first**, or the two
 *    focus traps fight: shift-Tab out of the top one lands in the bottom one
 *    and Esc closes both. `PageEditor.confirmDiscard` closes its opener by
 *    hand. Do the same rather than nesting.
 *
 * The copy rules are docs/copy-style.md and they are not decoration: the title
 * NAMES the act, the body states FACTS — counts, names, what goes — and each
 * button says what it does. No advice, no reassurance, no "Are you sure?".
 */
export type ConfirmRequest = {
  /** The act, named. "Delete 12 articles", never "Confirm" or "Are you sure?" */
  title: string;
  /** The one line under the title, where the act has a consequence in a line.
   *  Not a restatement of the title. */
  consequence?: ReactNode;
  /** One fact per line — counts, names, what stops. `null` and `false` drop
   *  out, so a conditional line can be written inline. */
  facts?: (string | null | false)[];
  /** The confirming button. What it DOES: "Delete 12 articles", "Merge the
   *  records". Never "OK", never "Yes". */
  confirmLabel: string;
  /** The way out, required: what staying means. "Keep it", "Keep editing",
   *  "Let it send", "Keep both records". Never a bare "Cancel": beside
   *  "Cancel event" it says the same word as the act
   *  (docs/design-source/ds/patterns.html, "Destructive confirmation"). */
  cancelLabel: string;
  /** `destructive` (the default) for anything that removes or overwrites;
   *  `primary` for an act that only goes forward, like sending. */
  tone?: "destructive" | "primary";
  /** 🛑 THE IRREVERSIBLE ONES GATE THE BUTTON BEHIND TYPING THIS, the same way
   *  the erase dialog does. Reserved for what nothing puts
   *  back: pass the fact the reader must have read — the count they are about
   *  to delete, the name they are about to merge into. */
  typeToConfirm?: string;
};

/**
 * Is the typed confirmation right? Trimmed, case-insensitive, whitespace
 * collapsed. Being pedantic about capitals tests typing accuracy rather than
 * intent, and the gate's only job is to stop the button being reached by a
 * return-key reflex.
 */
const typedMatches = (typed: string, want: string): boolean => {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  return typed.trim() !== "" && norm(typed) === norm(want);
};

/**
 * `const { confirm, confirmDialog } = useConfirm();` — await `confirm(...)` for
 * the answer, and render `{confirmDialog}` anywhere in the component's tree.
 *
 * One per component. Two questions cannot be on screen at once anyway, and a
 * single hook keeps the dialog's markup in one place rather than one copy per
 * act.
 */
export function useConfirm() {
  const [pending, setPending] = useState<{ req: ConfirmRequest; resolve: (ok: boolean) => void } | null>(null);
  const [typed, setTyped] = useState("");
  const fieldRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const confirm = useCallback((req: ConfirmRequest): Promise<boolean> => {
    setTyped("");
    return new Promise<boolean>((resolve) => setPending({ req, resolve }));
  }, []);

  /** Answer the question and take it off the screen. Every route out lands
   *  here — Esc, the backdrop, both buttons — so nothing can leave a promise
   *  unresolved with the dialog gone. */
  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  const req = pending?.req;
  const gate = req?.typeToConfirm;
  const ready = !gate || typedMatches(typed, gate);
  const confirmClass = req?.tone === "primary" ? "btn btn-primary" : "btn btn-destructive-solid";

  const confirmDialog = (
    <Dialog
      open={pending !== null}
      onClose={() => answer(false)}
      title={req?.title ?? ""}
      consequence={req?.consequence}
      size="confirm"
      // 🛑 THE FIELD WHERE THERE IS ONE, THE WAY OUT WHERE THERE IS NOT — never
      // the confirming button, because a dialog opened by a keystroke would then
      // be answered "yes" by the return-key reflex that opened it.
      //
      // It is also Dialog's own default (`fallbackFocus`). It is stated here
      // because this hook is where the rule is chosen, and a reader of its call
      // sites should not have to open Dialog to find out where the answer lands.
      initialFocusRef={gate ? fieldRef : cancelRef}
      actions={
        <>
          <button type="button" className={confirmClass} disabled={!ready} onClick={() => answer(true)}>
            {req?.confirmLabel ?? ""}
          </button>
          <button ref={cancelRef} type="button" className="btn btn-ghost" onClick={() => answer(false)}>
            {req?.cancelLabel ?? ""}
          </button>
        </>
      }
    >
      {/* Dialog renders no body band at all for a `null`, so a confirm that is
          only a question and two answers stays two lines tall. */}
      {req && (req.facts?.some(Boolean) || gate) ? (
        <div className="flex flex-col gap-4">
          {req.facts && <Facts lines={req.facts} />}
          {gate && (
            <label className="flex flex-col gap-1.5">
              <span className="text-ui-sm">
                Type <strong>{gate}</strong> to confirm
              </span>
              <input
                ref={fieldRef}
                className={inputCls}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}
        </div>
      ) : null}
    </Dialog>
  );

  return { confirm, confirmDialog };
}

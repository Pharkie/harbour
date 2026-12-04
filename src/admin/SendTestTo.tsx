import type { ReactNode } from "react";

import { isTestEmail } from "../lib/test-recipients";
import { Chip } from "./Chip";
import { lbl, pillBoxCls } from "./field-styles";
import { PersonPicker } from "./PersonPicker";

/**
 * 🛑 THE ONE SEND-A-TEST CONTROL. Campaigns and System emails both use it, and
 * a third screen that wants to send a test uses it too: one job, one control.
 * `tests/unit/send-test-chokepoint.test.ts` holds the boundary.
 *
 * What is shared is the PICKER and the button that drives it: you are on it by
 * default, people come from the person search (PersonPicker), and anyone else
 * is typed in. What is
 * NOT shared is the send itself — a campaign posts its composed blocks, a system
 * email posts a rendered template — so `onSend` is the caller's, and so is the
 * button's wording.
 *
 * `hint` is the caller's too, and it is nearly always absent: the two event
 * templates say the test is built from the event chosen above them, because the
 * picker up there looks like it only drives the preview. Everything else says
 * nothing (docs/copy-style.md — no helper sentences under controls). A standing
 * claim about whether sending works does NOT belong here: the send itself
 * reports the truth.
 */
export function SendTestTo({
  recipients,
  onChange,
  meEmail,
  onSend,
  sending,
  disabled = false,
  sendLabel = "Send test",
  hint,
}: {
  /** The addresses a test goes to. Empty = the acting admin's own (both services). */
  recipients: string[];
  /** Takes a value OR an updater, so it accepts a `useState` setter directly and
   *  this component never has to build a list from a captured render. */
  onChange: (next: string[] | ((prev: string[]) => string[])) => void;
  /** The signed-in admin's address — seeded as the first recipient and shown as "you". */
  meEmail: string;
  onSend: () => void | Promise<void>;
  sending: boolean;
  /** Caller's own precondition — e.g. a campaign with no content yet. */
  disabled?: boolean;
  sendLabel?: string;
  hint?: ReactNode;
}) {
  // 🛑 UPDATERS, NOT A LIST BUILT FROM THE PROP THIS RENDER CLOSED OVER.
  // `onChange([...recipients, e])` reads the recipients of the render the
  // handler was authored in, so two adds reaching the same state before a
  // re-render discard one of them, silently — the hazard
  // tests/unit/functional-state-updates.test.ts exists to stop. Its regex only
  // catches the object-spread shape, and an array in a prop callback is the same
  // bug wearing different clothes. The de-dupe is inside the updater for the
  // same reason, and returning `prev` unchanged keeps it safe under StrictMode's
  // double invocation.
  const add = (email: string) => {
    const e = email.trim().toLowerCase();
    if (!isTestEmail(e)) return;
    onChange((prev) => (prev.includes(e) ? prev : [...prev, e]));
  };

  return (
    <div>
      <span className={lbl}>Send test to</span>
      {hint && <p className="mt-1 text-ui-xs leading-[1.5] text-foreground-subtle">{hint}</p>}
      <div className={`${pillBoxCls} mt-1.5`}>
        {recipients.map((e) => (
          <Chip key={e} onRemove={() => onChange((prev) => prev.filter((x) => x !== e))} removeLabel={`Remove ${e}`}>
            {e === meEmail ? `you (${e})` : e}
          </Chip>
        ))}
        <PersonPicker
          // Keyed by ADDRESS: what a test is sent to is an email, not a record.
          itemFor={(p) => ({ id: p.email, label: p.name, sub: p.email })}
          exclude={(p) => !p.email || recipients.includes(p.email.toLowerCase())}
          onPick={(p) => add(p.email)}
          onCreate={(raw) => add(raw)}
          clearOnPick
          ariaLabel="Add a member or email to the test"
          placeholder="+ Add a recipient…"
          // §61: 24px of padding-plus-line-box, and it is the control that ADDS
          // a recipient. `min-h-11` (with a finger) only, not `min-w-11`: it is a text
          // field and already `w-full`. The chips' × is 44px there by itself.
          inputClassName="w-full bg-transparent px-1 py-1 text-ui-xs text-foreground placeholder:text-foreground-subtle focus:outline-none min-h-11 pointer-fine:min-h-auto"
        />
      </div>
      <button
        type="button"
        className="btn btn-ghost mt-2 px-3 py-2 text-ui-sm"
        disabled={sending || disabled}
        onClick={() => void onSend()}
      >
        {sending ? "Sending…" : sendLabel}
      </button>
    </div>
  );
}

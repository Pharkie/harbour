import type { ReactNode, Ref } from "react";

import { lbl } from "../field-styles";

// The event record's EDITING vocabulary, shared by the Details and Tickets
// forms (§101).
//
// 🛑 THIS IS THE EDIT SIDE ONLY. The READ side of every one of these fields is
// `RecField` from record/parts — sentence-case sans, never mono, because §43's
// load-bearing half is that a label on a single control is L3.
//
// 🛑 AND THE EDIT SIDE AGREES WITH IT: one label language everywhere. A field
// label here is `lbl` — the design source's 13.5px/500 sentence case — exactly
// as it is on every other admin form, so a label over one input (`Capacity`),
// a section heading (`Speakers`) and a column header (`Label`, `Price`)
// never share one treatment.
//
// 🛑 THE KICKER KEEPS ITS OWN JOB. Section heads
// (`Speakers`, `Links`, `Attachments`, `Recordings`), column
// headers and the figure captions in MoneyBlock are `.kicker`, because
// they are the thing the treatment is FOR. The test is role, not location: a
// label names one control, a kicker heads a group or a column.

// 🛑 THE FIELD CLASS IS NOT DEFINED HERE. `field-styles.ts` is the one place a
// field's look is decided. Re-exported rather than re-imported by every caller
// so the two forms in this folder stay together.
export { inputCls } from "../field-styles";

export { poundsToPennies } from "../../lib/format";

/** A field group (label + content). A `<div>`, not a `<label>`: it can wrap
 *  multiple controls (e.g. the speaker pills with × buttons), and a `<label>`
 *  forwards stray clicks to its first control. ArticleDetail does the same.
 *
 *  🛑 `required` IS A WORD, NOT AN ASTERISK, AND IT ONLY APPEARS WHERE IT IS
 *  TRUE (the "Required" tag, ds/components.html). An asterisk needs a legend
 *  somewhere else on the screen saying what an asterisk means, which is a
 *  sentence explaining the interface — the thing docs/copy-style.md exists to
 *  stop. Two labels on the create page carry the tag; every other field is
 *  optional by saying nothing. The RECORD never sets
 *  it: an event that already exists cannot fail to have a title. */
export function Labelled({ label, children, hint, wide = false, required = false }: { label: string; children: ReactNode; hint?: string; wide?: boolean; required?: boolean }) {
  return (
    <div className={`flex flex-col gap-1.5 ${wide ? "sm:col-span-2" : ""}`}>
      <span className={lbl}>
        {label}
        {required && <span className="tag tag-req ml-2" aria-hidden="true">Required</span>}
      </span>
      {children}
      {hint && <span className="text-ui-xs text-foreground-subtle">{hint}</span>}
    </div>
  );
}

/**
 * The button in the head of an event region that opens it for editing, and
 * closes it again.
 *
 * 🛑 PRIMARY WHILE THE REGION IS SHUT, because it is the one act on the tab:
 * on Details and Ticket types this region is the screen's one primary, and a
 * pale "Edit…" in the corner is easily missed. Setting the event up is a
 * Conference organiser's main job, so the control that starts it is the
 * strongest thing on the tab.
 *
 * 🛑 AND IT YIELDS ONCE THE REGION IS OPEN. Then Save, at the foot of the form,
 * is the primary (the rule CommitteeManager.tsx writes down), and this button
 * reads "Cancel", NOT "Done": Done reads as a commit. The record asks before
 * discarding anything typed.
 *
 * `ref` is the discard dialog's `returnFocusRef`: a click does not focus a
 * button in Safari, so without it closing the dialog drops focus on <body>.
 */
export function RegionEditButton({ editing, onClick, ref }: { editing: boolean; onClick: () => void; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button ref={ref} type="button" className={`btn btn-sm ${editing ? "btn-secondary" : "btn-primary"}`} onClick={onClick}>
      {editing ? "Cancel" : "Edit…"}
    </button>
  );
}

/** A value the record does not hold. One phrase, so an empty field reads the
 *  same wherever it appears, and never as a placeholder somebody typed. */
export function NotSet({ children = "None" }: { children?: ReactNode }) {
  return <span className="text-foreground-subtle">{children}</span>;
}

// Shared print affordances for admin lists.
//
// The heavy lifting is already done once, globally, in styles/global.css's
// `@media print` block (ink-on-paper colours including the dark-theme tokens,
// admin chrome hidden, table headers repeated per page, rows kept whole). These
// two pieces are what each list still has to supply for itself: a way to trigger
// the print, and a caption saying what the reader is holding.
//
// Why a shared component rather than three copies: the caption is the part that's
// easy to get wrong and easy to skip, and a printed list of members WITHOUT its
// date and filters gets circulated for months with nobody able to tell whether
// it's current or complete. Reports already prints its period for exactly this
// reason (see Reports.tsx). Making it one component makes it the default.

import { fullDateTime } from "../lib/format.js";

/** Triggers the browser's print dialogue (which is also its Save-as-PDF). Hidden
 *  from the printout itself. */
export function PrintButton({ label = "Print / PDF" }: { label?: string }) {
  return (
    <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs print:hidden" onClick={() => window.print()}>
      {label}
    </button>
  );
}

/**
 * A print-ONLY caption: what this list is, what was filtered to produce it, and
 * when it was taken.
 *
 * Screen-hidden because all three facts are already on screen, in controls that
 * `print:hidden` removes — which is precisely how they'd vanish from the paper.
 *
 * `lines` should describe the filters in force. An unfiltered list says so rather
 * than staying silent: "everyone" and "the ones I'd filtered to" look identical on
 * paper, and the difference matters when someone is using the sheet to check who
 * was missed.
 */
export function PrintCaption({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="hidden print:block">
      <h1 className="text-ui font-semibold">{title}</h1>
      {lines.map((l) => (
        <p key={l} className="text-ui-xs">
          {l}
        </p>
      ))}
      {/* Generated at render, so it's the moment the page was produced. */}
      <p className="text-ui-xs">Printed {fullDateTime(new Date())}</p>
    </div>
  );
}

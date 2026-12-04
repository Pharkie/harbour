// THE WARNING NOTICE: the one place in Harbour that says "this is not working
// normally yet".
//
// 🛑 WHAT IT MEANS. Gold is the step between information (teal) and failure
// (coral-700): something is not broken, and it is also not finished; you must
// do a thing, or know a thing, before what you are looking at behaves the way
// you expect. Something a user must act on belongs here, not in teal, where it
// reads as information and is read past.
//
// 🛑 WHAT NOT TO USE IT FOR. Not information: that is `.notice-info`, and a
// notice nobody must act on is noise in gold. Not failure: that is
// `.notice-danger`. Not a STATUS: that is the `.tag` vocabulary in global.css
// (`tag-warn` is the gold fill), and a tag inside a row is a different object
// from a band across a screen.
//
// TWO SHAPES, one hue:
//
//   `<ActionRequired>`: the design system's notice, `.notice .notice-warning`
//   (ds/space.html, "Notice / callout"): the gold-100 tint, a 3px rule in the
//   hue down its left, no full border, square. It sits in the flow of a page,
//   inside a column, and it is the shape to reach for by default.
//
//   `<StateBand>`: full-bleed across the top of a record, above the breadcrumb.
//   A left rule is wrong here because at full bleed the left edge is off the
//   side of the screen; the band separates itself from the page with a bottom
//   edge in the hue instead. Used where ONE fact changes what everything below
//   it means: this record is archived, this event is cancelled, this page is a
//   draft. A tint alone is too quiet: a few percent of warmth reads as nothing
//   unless a normal record is beside it for comparison.
//
// 🛑 THE WORDS ARE INK in both shapes (ds/colour.html, "a notice's words are
// ink"): the tint and the edge carry the hue. Only the triangle is gold.
//
// 🛑 COLOURS COME FROM THE SEMANTIC CUSTOM PROPERTIES, never a hex and never a
// ramp utility: `--warning-bg` and `--warning` both flip in dark mode.

import type { ReactNode } from "react";

/** The band's surface. The notice's is `.notice-warning`, in global.css. */
const BAND = {
  background: "var(--warning-bg)",
  color: "var(--text-primary)",
  borderColor: "var(--warning)",
} as const;

/** The warning triangle, in the hue, as the edge beside it is. */
function WarningMark() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      // Optically aligned to the first line of text rather than to the box:
      // `items-start` on the row puts a 18px glyph 2px above a 14.5px cap height.
      className="mt-px shrink-0"
      style={{ color: "var(--warning)" }}
    >
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

export type ActionRequiredProps = {
  /** The thing you must do, as a sentence. Not a category word. */
  children: ReactNode;
  /**
   * The control that does it, if there is one on this screen. A notice that
   * names an action and does not offer it has to be obeyed somewhere else, and
   * is easily read past.
   */
  action?: ReactNode;
  /** Extra layout classes (margins). Never colours: `.notice-warning` sets them. */
  className?: string;
  /**
   * `role="alert"` interrupts a screen reader, which is right for something that
   * has just appeared in response to what the user did and wrong for something
   * that was on the page when it loaded. Default off: most of these are present
   * from first paint, and an alert nobody triggered is announced at a moment
   * that makes no sense.
   */
  live?: boolean;
};

/**
 * "You must do something before this works." The warning notice: tint, 3px
 * left rule, words in ink.
 */
export function ActionRequired({ children, action, className, live = false }: ActionRequiredProps) {
  return (
    <div
      {...(live ? { role: "alert" as const } : {})}
      data-action-required=""
      className={`notice notice-warning flex flex-wrap items-start gap-x-3 gap-y-2 text-ui-sm ${className ?? ""}`}
    >
      <WarningMark />
      <div className="min-w-0 flex-1 leading-snug">{children}</div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/**
 * The band's default inner layout: the admin record's full-bleed row. `px-7`
 * lines the first word up with the breadcrumb underneath it.
 */
const BAND_CONTENT = "flex flex-wrap items-baseline gap-x-2 gap-y-1 px-7 py-3 text-ui-sm";

export type StateBandProps = {
  /**
   * The fact and its consequences. Set the fact itself in `font-medium` — it is
   * the sentence the reader must not miss — and the consequence plain beside it.
   */
  children: ReactNode;
  /** Extra classes on the BAND (sticky, z-index). Never colours. */
  className?: string;
  /**
   * Replaces the inner row's layout. The public site's draft bar uses this to
   * centre its content on the site's 1240px grid instead of running to the
   * window edges, which is the only reason the band has an inner element at all.
   */
  contentClassName?: string;
  /** Show the warning triangle. The public site does; the admin record does not. */
  icon?: boolean;
  /**
   * A landmark name. Present ⇒ the band becomes `role="region"` with this label,
   * which is how assistive technology reaches content that never changes.
   * `role="status"` would be wrong: it announces a region whose content CHANGES,
   * and this content is there from the moment the page exists, so it is never
   * read out at all.
   */
  label?: string;
};

/**
 * The full-bleed band across the top of a record: archived, cancelled, draft.
 * One fact that changes what everything below it means.
 */
export function StateBand({ children, className, contentClassName, icon = false, label }: StateBandProps) {
  return (
    <div
      {...(label ? { role: "region" as const, "aria-label": label } : {})}
      className={`border-b ${className ?? ""}`}
      style={BAND}
    >
      <div className={contentClassName ?? BAND_CONTENT}>
        {icon ? <WarningMark /> : null}
        {children}
      </div>
    </div>
  );
}

import { Link } from "react-router-dom";

import { ROW_HIGHLIGHT } from "./useRowKeyboard";

// THE PHONE CARD (design §91, `ds/components.html` → "Tables on mobile: the
// stacked card"). Below `lg` an admin table becomes a list of these. It never
// scrolls sideways: a sideways table hides the column that decides the row, and
// the header that would tell you the column exists is the first thing off
// screen.
//
// 🛑 ONE ANATOMY, FIVE SCREENS. The design draws people, journal, campaigns,
// events and event attendees as five instances of the SAME card, which is why
// this is a component and not a pattern to re-type. The five differ only in
// what they put in each slot; if a screen wants a sixth slot, the answer is
// almost always that a column did not earn the phone.
//
// The four callers design drew, plus the lists it did not draw (donations,
// UKCP renewals and more), which are the same rule applied consistently. Two divergences from the boards are
// deliberate and written up in `design-source/FEEDBACK-from-claude-code.md`:
// the journal and campaigns boards put the mono line BELOW the title and give
// campaigns four figures, where the DS page's anatomy — the artefact this
// component implements — puts the kicker above and caps figures at three.
//
// 🛑 THE ATTENDEE CARD IS NOT ONE OF THESE. It stacks, it is a documented
// VARIANT (kicker under the title, a 44px Attended control, no figures row),
// and it lives in EventAttendees.tsx. Editing this file does not change it.
//
// The sizes below are the nearest step of the build's type scale, not the px
// off the drawing (§39). Two are worth stating because they look like errors:
//
//  · the FIGURE LABEL is `text-kicker` (11px). 12px is the floor in both
//    products and the kicker is its one documented exception — mono, uppercase,
//    letterspaced, and never carrying information available nowhere else. A
//    9.5px caption has no step, and rounding it up to 12px makes the label
//    compete with its own value.
//  · the TITLE is serif at `text-body` (17px). It is the row's identity, and
//    serif is what separates it from the sans furniture around it.

export type Figure = {
  /** The number. Mono and tabular so a column of them lines up. */
  value: React.ReactNode;
  /** What it counts. Two or three per card; a fourth is a column that did not
   *  earn the phone. */
  label: string;
};

/**
 * The selection slot: a 44px checkbox column to the left of the card body.
 *
 * 🛑 OPT-IN, AND THAT IS THE WHOLE DESIGN. The DS page warns against widening
 * the anatomy with a control the other lists would leave empty, so a list that
 * passes nothing gets no column, no gap, no reserved space. Only People,
 * Journal and UKCP renewals pass it, because only those three have a bulk
 * action to reach.
 * three have a bulk action to reach.
 *
 * 🛑 IT CANNOT LIVE INSIDE THE CARD. The card is one `<Link>`, and a checkbox
 * inside an anchor is a control whose every click also navigates, so the slot
 * is a sibling of the link, and the two sit in a flex row that wears the border
 * and the highlight the link wears when there is no slot.
 */
export type CardSelect = {
  checked: boolean;
  onChange: () => void;
  /**
   * The accessible name, e.g. "Select Jane Doe". Required, not optional: a
   * column of identical unnamed checkboxes is unusable by anyone not looking at
   * it, and the desktop rows already name theirs.
   */
  label: string;
};

export function StackedCard({
  to,
  kicker,
  title,
  qualifiers = [],
  figures = [],
  status,
  active = false,
  select,
  elRef,
}: {
  /** The whole card is one link.
   *
   *  🛑 REQUIRED. A card that looks tappable and does nothing is worse than a
   *  table; a list with genuinely nothing to open needs its own branch, never
   *  a `#`. */
  to: string;
  /** Whatever the list is SORTED BY — the date on events, the surname initial
   *  on people, the issue on articles. A scanning eye needs the sort key first
   *  or the order of the list is invisible. */
  kicker: React.ReactNode;
  /** The row's identity. */
  title: React.ReactNode;
  /** The columns that describe rather than measure: place, category, author.
   *
   *  🛑 EMPTY STRINGS ARE DROPPED TOO, not just nullish ones. A service that
   *  normalises a nullable column with `?? ""` (as `listEvents` does for
   *  category and location) hands this an empty string, which `??` in the
   *  caller cannot catch, and a card would read "·  · Draft". */
  qualifiers?: (React.ReactNode | null | undefined | false)[];
  figures?: Figure[];
  /** A tag. Pushed to the right of the figures row. */
  status?: React.ReactNode;
  /** 🛑 THE ↓/↵ HIGHLIGHT REACHES THE CARDS TOO. ↓ and ↵ work from the
   *  search box at every width, and `useRowKeyboard` counts the
   *  same `rows` array whatever is drawn, so without this ↓ below `lg` would
   *  move a highlight on a hidden table row (a display:none node is out of the
   *  accessibility tree), and ↵ would open a record nobody could see was
   *  selected. Between 768 and 1023px that is a half-screen desktop window, an
   *  iPad in portrait, or a 1280px screen at 400% zoom, which WCAG 1.4.10
   *  reflow explicitly covers. */
  active?: boolean;
  /** Tick-to-select. Omitted ⇒ no checkbox column at all. See `CardSelect`. */
  select?: CardSelect;
  /** `kbd.rowRef(i)` — captured so the active card scrolls into view. */
  elRef?: (el: HTMLElement | null) => void;
}) {
  const quals = qualifiers.filter((q) => q !== null && q !== undefined && q !== false && q !== "");
  const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary";
  // Without a selection slot the link IS the row, so it carries the rule, the
  // padding and the highlight. With one, the wrapper below takes all three over
  // and the link keeps only its own padding — otherwise the rule would stop
  // short of the checkbox and the highlight would leave it unlit.
  const className = select
    ? `block min-w-0 flex-1 py-3.5 pr-4 text-foreground no-underline ${focusRing}`
    : `block border-t border-border px-4 py-3.5 text-foreground no-underline ${focusRing} ${active ? ROW_HIGHLIGHT : ""}`;
  const body = (
    <>
      <div className="kicker">{kicker}</div>
      <div className="mt-0.5 font-serif text-body font-semibold leading-snug">{title}</div>
      {quals.length > 0 && (
        <div className="mt-1 text-ui-sm text-foreground-subtle">
          {quals.map((q, i) => (
            <span key={i}>
              {/* 🛑 THE SPACES ARE OUTSIDE THE HIDDEN SPAN, and that is §90
                  again in its other form. The middot is decoration, so it is
                  aria-hidden — but hiding it removes the ONLY thing separating
                  two adjacent elements, and a screen reader then reads
                  "OnlineZoomWebinar". Real text nodes either side survive into
                  the accessible name; the glyph between them does not need to.
                  Same rule as the tab count, different shape: a separator you
                  hide has to leave a space behind. */}
              {i > 0 && (
                <>
                  {" "}
                  <span aria-hidden="true">·</span>{" "}
                </>
              )}
              {q}
            </span>
          ))}
        </div>
      )}
      {/* 🛑 THE RULE BELONGS TO THE FIGURES, NOT TO THE STATUS. §91 reads
          "Figures: a rule, then a flex row of mono value-over-label pairs" and
          then "Status: a tag, margin-left:auto ON THE FIGURES ROW", so a card
          with no figures has no figures row for the tag to sit on, and drawing
          one anyway gives a lone tag its own full-width rule with empty space
          beside it. Without figures the tags sit under the qualifiers,
          left-aligned, which is what the journal artboard draws. */}
      {figures.length === 0 && status && <div className="mt-2 flex flex-wrap gap-1.5">{status}</div>}
      {figures.length > 0 && (
        <div className="mt-2.5 flex items-end gap-6 border-t border-border pt-2.5">
          {figures.map((fg) => (
            <div key={fg.label}>
              <div className="mono tnum text-small leading-none">{fg.value}</div>
              {/* 🛑 The label is a separate element from its value, so the pair
                  needs no accessible name of its own here — they are read in
                  order inside one card, not welded into one control's name
                  (§90 is about a CONTROL whose label is assembled from two
                  elements; this is text). */}
              <div className="mono mt-1 text-kicker uppercase text-foreground-subtle">{fg.label}</div>
            </div>
          ))}
          {status && <div className="ml-auto">{status}</div>}
        </div>
      )}
    </>
  );
  // 🛑 SEPARATED BY A RULE, NOT BY A GAP OR A BORDER BOX. A list of bordered
  // cards reads as a grid of unrelated objects rather than as one list; the
  // rule says "these are rows" while the stacking says "this is a phone".
  // 🛑 NO `data-row`, BUT THE HIGHLIGHT STILL LANDS HERE. Both layouts are in
  // the DOM at once (one hidden by breakpoint, not unmounted), so tagging both
  // would double every row for every spec that counts `[data-row]` — hence the
  // attribute stays on the table row alone. The ↓/↵ HIGHLIGHT is a different
  // question and the opposite answer: it is not a desktop-only affordance,
  // because "below lg" includes a half-screen desktop window and a zoomed page,
  // so `active` and `elRef` come through and the card wears the same highlight
  // the table row does.
  const link = (
    <Link to={to} ref={elRef} aria-current={active || undefined} className={className}>
      {body}
    </Link>
  );
  if (!select) return link;
  return (
    // 🛑 THE ROW IS THE FLEX WRAPPER only when a list opts in; an unselectable
    // list renders the bare link.
    //
    // 🛑 NO `data-row` HERE EITHER. Both layouts are in the DOM at once, so
    // tagging the card would double every `[data-row]` count in the specs:
    // match a card by its checkbox's accessible name, or by `adminRows()`.
    <div
      className={`flex items-stretch border-t border-border ${active ? ROW_HIGHLIGHT : ""} ${select.checked ? "bg-accent" : ""}`}
    >
      {/* 🛑 44px MINIMUM TARGET (§61), and it is the LABEL that provides it, not
          the 22px box inside it — the same call the admin's desktop rows make
          and the same shape the attendee card uses for Attended. `items-stretch`
          on the row makes this column as tall as the card, so the real target is
          44 x the whole row: a thumb aimed anywhere down the left edge selects.

          🛑 NO `stopPropagation` HERE, unlike the desktop rows. Theirs need it
          because the row itself is the click target that navigates; this
          wrapper is an inert `<div>` and the link is a SIBLING, so a click on
          the label reaches nothing but its own checkbox. The handler would
          put a mouse listener on a non-interactive element, which the a11y
          lint rightly refuses. */}
      <label className="flex w-11 shrink-0 cursor-pointer items-start justify-center pt-3.5">
        <input
          type="checkbox"
          checked={select.checked}
          onChange={select.onChange}
          aria-label={select.label}
          // Space on a focused checkbox toggles it natively; nothing here may
          // preventDefault, or the one keyboard gesture for selection is gone.
          className="mt-1"
        />
      </label>
      {link}
    </div>
  );
}

/** The list wrapper. Hidden from `lg` up, where the table takes over — the two
 *  are alternatives, never both on screen at once. */
export function StackedCards({ children }: { children: React.ReactNode }) {
  // 🛑 NO SORT HEADERS IN HERE, and that is the design rather than an omission:
  // sorting on a phone is the filter bar's job, and a 10px header link is a
  // target nobody can hit. The too-small sort headers are not fixed, they go
  // with the table.
  //
  // 🛑 `print:hidden` IS LOAD-BEARING, and it is here rather than at the call
  // site so no adopter has to remember it. `lg:` resolves against the PAPER
  // width when the browser switches to print media, which is a width nothing
  // in this code chose — so without an explicit rule a printed list gets both
  // layouts or neither, depending on the sheet. Paper always gets the table:
  // it is the drawing with the column headings on it, and a sheet has no
  // scrollbar to hide anything behind. The caller pairs this with `print:block`
  // on the table (see EventsList, EventAttendees).
  return <div className="lg:hidden print:hidden">{children}</div>;
}

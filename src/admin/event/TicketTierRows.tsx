import { useId, useState } from "react";

import type { TicketTier } from "../data";
import { MAX_SALE_WEEKS_BEFORE } from "../../lib/event-tiers";
import { audienceFields, TICKET_AUDIENCE_LABEL, TICKET_AUDIENCES, ticketAudience, type TicketAudience } from "../../lib/ticket-audience";
import { inputRowCls, lbl } from "../field-styles";
import { PoundsInput } from "../PoundsInput";

/**
 * THE TIER TABLE — ONE COPY, WHEREVER TIERS ARE TYPED.
 *
 * It is rendered by `TicketFields`, so by both the event record's Tickets tab
 * and the create page. The row carries a lot that is not obvious from looking
 * at it — the column head that disappears with the columns, the stack below one
 * line, an `aria-label` on every control because the visible labels hide on one
 * line, the Free box that hides the price, a 44px remove target on a phone — all of it
 * argued for in PRs #232 and #238.
 *
 * 🛑 `setTiers` TAKES AN UPDATER, NOT A LIST, and that is not a style choice.
 * A setter handed `{ ...state }` spreads the object THIS render closed over, so
 * two edits in one React batch lose the first with nothing thrown
 * (`tests/unit/functional-state-updates.test.ts`), so the contract is "here is
 * a function from the current list to the next one".
 */
// Tailwind reads class names off the source, so every layout below is whole
// literals rather than a template.
//
// 🛑 THE LAYOUT ASKS ITS OWN WIDTH, NOT THE WINDOW'S. Seven controls on one line
// ("At most" and "On sale until" among them) squeeze the selects at most widths
// a screen gives the Tickets tab. The tab sits beside a rail on the record and
// without one on the create page, so the window's width says little about the
// row's; the wrapper is an `@container` and the wide row decides by it: one
// field to a line, then two, then three, and one row only from 56rem.
//
// 🛑 AND ON ONE ROW EVERY SELECT HAS A FLOOR. A bare `fr` track squeezes
// rather than overflows, so a clipped select passes every "nothing scrolls
// sideways" check. `minmax(<its widest option>, …)` keeps each select whole;
// the floors add up to under 56rem with the gaps, so the row never overflows
// either. Label and Note are text boxes and take what is left. Free is a fixed
// 3rem rather than `auto`: the head and each row are separate grids, and an
// `auto` track sizes to its own grid's content, so "Free" and its box would
// not line up.
type Layout = {
  /** The row's grid, below its breakpoint and on one line. */
  row: string;
  /** The column head: shown only while the row is one line. */
  head: string;
  /** A field's own label: shown only while the row is NOT one line. */
  label: string;
  /** The remove button's words, stacked and on one line. */
  removeWords: string;
  removeGlyph: string;
  /** The remove button's own box: 44px tall off one line (§61). */
  remove: string;
};
const wide = (cols: string): Layout => ({
  // Every cell starts at the top, on one line too, so a cell that grows (the
  // refusal under a £ box, a date under On sale until) leaves the others on the
  // input line instead of pulling them to its middle.
  row: `grid-cols-1 items-start @lg:grid-cols-2 @2xl:grid-cols-3 ${cols}`,
  head: `hidden @4xl:grid ${cols}`,
  label: "@4xl:hidden",
  removeWords: "@4xl:hidden",
  removeGlyph: "hidden @4xl:inline",
  // At the start of its own line, under the fields it removes, rather than
  // centred in whichever column it wraps into.
  // On one line, an input's height (2rem with a mouse), so the × sits on the
  // input line; with a finger the inputs and the × are 44px.
  remove: "justify-self-start @4xl:justify-self-auto @4xl:pointer-fine:min-h-0 @4xl:pointer-fine:h-8",
});
const layout = wide("@4xl:grid-cols-[minmax(6rem,0.9fr)_3rem_minmax(6rem,0.7fr)_minmax(10rem,1.1fr)_minmax(7.5rem,0.8fr)_minmax(9.5rem,1.2fr)_minmax(5rem,0.6fr)_auto]");

/** The weeks the "On sale until" choice offers by name. Further out than this
 *  is a date; a stored figure beyond it (set through the API) is added to the
 *  list rather than shown as nothing. */
const WEEKS_OFFERED = 12;

/**
 * A ticket type as the editor holds it: the stored fields, plus two marks that
 * no save sends (both saves name the fields they send).
 *
 * 🛑 A TYPE IS PRICED WHEN IT HAS A PRICE, *OR* WHILE `priceOpen` SAYS ITS FREE
 * BOX IS UNTICKED AND THE PRICE IS STILL TO BE TYPED. The stored shape is one
 * number, 0 being free, so a £ box derived from `pricePennies > 0` alone would
 * vanish the moment Free is unticked, or the moment a £7 box is cleared to
 * retype it. A nominal 1p instead would put £0.01 in the box for the editor to
 * notice and clear. The mark travels with its row, so removing a row above it
 * cannot hand it to another.
 */
export type EditorTier = TicketTier & {
  priceOpen?: boolean;
  /** A Save was refused for this row's missing price. Typing in its £ box or
   *  ticking Free takes it off, so nothing new is reported while somebody
   *  types; the row is judged again at the next Save. */
  priceRefused?: boolean;
};

/** Under the £ box, and beside Save, when a Save is refused for it. */
export const PRICE_MISSING = "Enter a price, or tick Free.";

/** 🛑 FREE UNTICKED AND NO PRICE IS REFUSED, NEVER SAVED AS FREE. Stored, it
 *  would be 0, which is a free ticket: a type left without its price would be
 *  given away. */
const priceMissing = (t: EditorTier) => t.priceOpen === true && t.pricePennies <= 0;

/** The rows with each refused one marked, for a Save to put back in the draft
 *  instead of saving; null when every row is free or priced. */
export function refuseMissingPrices(tiers: readonly EditorTier[]): EditorTier[] | null {
  return tiers.some(priceMissing) ? tiers.map((t) => (priceMissing(t) ? { ...t, priceRefused: true } : t)) : null;
}

/** Whether a refused row still has no price: the line beside Save goes when
 *  the last one is put right. */
export const priceRefusalStands = (tiers: readonly EditorTier[]) => tiers.some((t) => t.priceRefused === true && priceMissing(t));

/** The caret into the first refused £ box, a frame after the refusal has
 *  rendered its mark. */
export function focusRefusedPrice() {
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLInputElement>('input[aria-label="Price in pounds"][aria-invalid="true"]');
    box?.scrollIntoView({ block: "center" });
    box?.focus();
  });
}

export function TicketTierRows({
  tiers,
  setTiers,
}: {
  tiers: EditorTier[];
  setTiers: (next: (prev: EditorTier[]) => EditorTier[]) => void;
}) {
  const ids = useId();
  // "A date" chosen before the date is typed: without it the choice would snap
  // back to "—" because no date is stored yet.
  const [dateIntent, setDateIntent] = useState<Set<number>>(new Set());
  const setTier = (i: number, patch: Partial<EditorTier>) => setTiers((prev) => prev.map((t, j) => (j === i ? { ...t, ...patch } : t)));

  return (
    <>
      <div className="@container mt-1.5 overflow-hidden rounded border border-border">
        {/* 🛑 THE COLUMN HEAD IS THE LABELLING, SO IT GOES WHEN THE COLUMNS DO.
            Off one line the row stacks and each control carries its own label;
            a column head over a stack labels nothing and lies about the
            layout.

            🛑 WHICH IS ALSO WHY THE TWO ARE DRAWN DIFFERENTLY.
            This row heads the COLUMNS, so it keeps `.kicker`. The
            `layout.label` words inside the stack each name ONE control, so they are field
            labels and take `lbl` like every other label in the editor. Same
            word, two jobs, and the layout has already said which is which —
            they are never both on screen. */}
        <div className={`col-head gap-3 border-b border-border bg-recessed px-3 py-2 ${layout.head}`}>
          <span>Label</span>
          <span>Free</span>
          <span>Price</span>
          <span>Who can book</span>
          <span>At most</span>
          <span>On sale until</span>
          <span>Note</span>
          <span />
        </div>
        {tiers.map((t, i) => {
          const priced = t.pricePennies > 0 || t.priceOpen === true;
          const refused = t.priceRefused === true && priceMissing(t);
          const errorId = `${ids}-price-${i}`;
          return (
            // 🛑 IT STACKS OFF ONE LINE. The Ticket types tab is a real phone
            // destination (§147's chooser), and seven controls in `fr`
            // columns do not fit a phone's row.
            //
            // 🛑 AND THE OVERFLOW GUARD CANNOT SEE IT. `fr` columns SQUEEZE
            // rather than overflow, so a row of them reports
            // scrollWidth − clientWidth = 0 while being unusable — the same
            // passes-for-the-wrong-reason shape as the Issues tab's
            // fractional columns. Do not restore a single-track grid here on
            // the strength of a green overflow check.
            <div key={i} className={`grid gap-3 border-b border-border px-3 py-2 last:border-0 ${layout.row}`}>
              {/* 🛑 THE `aria-label` IS NOT REDUNDANT BESIDE THE STACKED ONE.
                  The visible label hides on one line, and `display: none` text
                  is excluded from the accessible name — so on one line this box
                  would have no name at all. The explicit name holds at EVERY
                  width and contains the visible word, so a speech user saying
                  "Label" still hits it. */}
              <label className="flex flex-col gap-1">
                <span className={`${lbl} ${layout.label}`}>Label</span>
                <input aria-label="Ticket type label" className={`${inputRowCls} text-ui-sm`} value={t.label} onChange={(ev) => setTier(i, { label: ev.target.value })} />
              </label>
              {/* 🛑 FREE IS ITS OWN CONTROL, NOT A STATE OF THE PRICE. A price is
                  only asked for when the type is not free, so the box goes
                  while Free is ticked. Ticking it stores 0; unticking it opens
                  the £ box, held open by `priceOpen` until a price is typed.
                  The box's line is an input's height (44px, 2rem from `lg`,
                  the floor it keeps on one line, where the word beside the box
                  hides and takes its line height with it), so the box centres
                  on the input line;
                  where the fields beside it carry labels above them an
                  invisible one keeps it on their input line. */}
              <label className="flex flex-col gap-1">
                <span aria-hidden="true" className={`${lbl} invisible hidden @lg:block @4xl:hidden`}>
                  Free
                </span>
                <span className="flex min-h-11 items-center gap-2 border border-transparent py-1.5 text-ui-sm pointer-fine:min-h-8">
                  <input
                    type="checkbox"
                    aria-label="Free"
                    checked={!priced}
                    onChange={(ev) => {
                      // `undefined`, not `false`, so a row put back as it was
                      // compares equal to the record and the draft is not dirty.
                      if (ev.target.checked) setTier(i, { pricePennies: 0, priceOpen: undefined, priceRefused: undefined });
                      else setTier(i, { priceOpen: true });
                    }}
                  />
                  <span className={layout.label}>Free</span>
                </span>
              </label>
              {priced ? (
                <label className="flex flex-col gap-1">
                  <span className={`${lbl} ${layout.label}`}>Price</span>
                  <span className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
                    £
                    {/* Typing holds the row priced too: clearing a £7 box to
                        retype it stores 0, and the box must not go with it.
                        Left cleared, the next Save refuses it. */}
                    <PoundsInput
                      className={`${inputRowCls} w-16 text-ui-sm`}
                      pennies={t.pricePennies > 0 ? t.pricePennies : null}
                      aria-label="Price in pounds"
                      aria-invalid={refused ? true : undefined}
                      aria-describedby={refused ? errorId : undefined}
                      onPennies={(p) => setTier(i, { pricePennies: p ?? 0, priceOpen: true, priceRefused: undefined })}
                    />
                  </span>
                  {refused && (
                    <span id={errorId} className="text-ui-xs text-danger">
                      {PRICE_MISSING}
                    </span>
                  )}
                </label>
              ) : (
                // Holds the Price cell wherever the row has columns, so ticking
                // Free takes the £ box away and moves nothing else: on one line
                // the cells after it stay under their heads, and in a two- or
                // three-column stack a free row lines up with the priced rows
                // around it. One field to a line, there is nothing to line up.
                <div aria-hidden="true" className="hidden @lg:block" />
              )}
              {/* Who can book, in the four audiences lib/ticket-audience.ts
                  composes from the stored fields. A declared rate and a student
                  members' rate are kept out of the headline prices; both still
                  sell and are listed in full on the event page. */}
              <label className="flex flex-col gap-1">
                <span className={`${lbl} ${layout.label}`}>Who can book</span>
                {/* Named at every width, like the two boxes either side of
                    it: the word above hides on one line. */}
                <select
                  aria-label="Who can book"
                  className={`${inputRowCls} text-ui-sm`}
                  value={ticketAudience(t)}
                  onChange={(ev) => setTier(i, audienceFields(ev.target.value as TicketAudience))}
                >
                  {TICKET_AUDIENCES.map((a) => (
                    <option key={a} value={a}>
                      {TICKET_AUDIENCE_LABEL[a]}
                    </option>
                  ))}
                </select>
              </label>
              {/* "At most N places": a ceiling drawn from the event's capacity,
                  not a share of it — blank is no limit beyond the total, and the
                  limits need not add up to it. The only refusal is a limit above
                  the total, and that is the server's, named under Save
                  (`updateEvent`). */}
              <label className="flex min-w-0 flex-col gap-1">
                <span className={`${lbl} ${layout.label}`}>At most</span>
                <span className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    aria-label="At most, places"
                    className={`${inputRowCls} w-16 min-w-0 text-ui-sm`}
                    value={t.maxPlaces ?? ""}
                    placeholder="—"
                    onChange={(ev) => setTier(i, { maxPlaces: ev.target.value === "" ? null : Number(ev.target.value) })}
                  />
                  places
                </span>
              </label>
              {/* An early rate's end: ONE choice with two kinds of answer, a
                  day or a number of weeks before the event. Weeks move with the
                  event's date; a day does not. Blank is on sale until the event,
                  which at least one type must be (`updateEvent` names it under
                  Save). */}
              <div className="flex flex-col gap-1">
                <span className={`${lbl} ${layout.label}`}>On sale until</span>
                <select
                  aria-label="On sale until"
                  className={`${inputRowCls} text-ui-sm`}
                  value={t.saleEndsOn || dateIntent.has(i) ? "date" : t.saleEndsWeeksBefore ? `w${t.saleEndsWeeksBefore}` : ""}
                  onChange={(ev) => {
                    const v = ev.target.value;
                    setDateIntent((prev) => {
                      const next = new Set(prev);
                      if (v === "date") next.add(i);
                      else next.delete(i);
                      return next;
                    });
                    if (v === "date") setTier(i, { saleEndsWeeksBefore: null });
                    else setTier(i, { saleEndsOn: null, saleEndsWeeksBefore: v ? Number(v.slice(1)) : null });
                  }}
                >
                  <option value="">—</option>
                  <option value="date">A date</option>
                  {weekChoices(t.saleEndsWeeksBefore).map((w) => (
                    <option key={w} value={`w${w}`}>
                      {w === 1 ? "1 week before" : `${w} weeks before`}
                    </option>
                  ))}
                </select>
                {(t.saleEndsOn || dateIntent.has(i)) && (
                  <input
                    type="date"
                    aria-label="Last day on sale"
                    className={`${inputRowCls} text-ui-sm`}
                    value={t.saleEndsOn ?? ""}
                    onChange={(ev) => setTier(i, { saleEndsOn: ev.target.value || null })}
                  />
                )}
              </div>
              <label className="flex flex-col gap-1">
                <span className={`${lbl} ${layout.label}`}>Note</span>
                {/* Named for the same reason as the Label box above: the
                    visible word hides on one line and so is not an accessible
                    name there. */}
                <input
                  aria-label="Ticket type note"
                  className={`${inputRowCls} text-ui-sm`}
                  value={t.eligibility ?? ""}
                  placeholder="—"
                  onChange={(ev) => setTier(i, { eligibility: ev.target.value })}
                />
              </label>
              {/* 44px on a phone (§61): stacked it is a real row of its own
                  rather than a 10px glyph wedged into a squeezed column.
                  It is also how a seeded default row is refused. */}
              <button
                type="button"
                className={`inline-flex min-h-11 min-w-11 items-center justify-center text-foreground-subtle hover:text-primary pointer-fine:min-w-0 ${layout.remove}`}
                onClick={() => {
                  setDateIntent((prev) => afterRemoving(prev, i));
                  setTiers((prev) => prev.filter((_, j) => j !== i));
                }}
                aria-label="Remove ticket type"
              >
                <span className={layout.removeWords}>Remove this ticket type</span>
                <span className={layout.removeGlyph}>×</span>
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="btn btn-ghost mt-2 px-3 py-1.5 text-ui-xs"
        // Free unticked: the £ box asks for the price rather than the new
        // type presuming itself free.
        onClick={() => setTiers((prev) => [...prev, { label: "", pricePennies: 0, priceOpen: true, audience: "public", eligibility: null, concession: false }])}
      >
        + Add ticket type
      </button>
    </>
  );
}

/** The row numbers an intent set holds once row `i` is removed: it goes, and
 *  every row below it moves up one. Without this the intent stays on the
 *  NUMBER, so removing a row hands its "A date" to the row that slid into its
 *  place. */
function afterRemoving(rows: Set<number>, i: number): Set<number> {
  return new Set([...rows].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j)));
}

/** 1 to `WEEKS_OFFERED`, plus a stored figure beyond them, in order. */
function weekChoices(stored: number | null | undefined): number[] {
  const offered = Array.from({ length: WEEKS_OFFERED }, (_, k) => k + 1);
  return stored != null && stored > WEEKS_OFFERED && stored <= MAX_SALE_WEEKS_BEFORE ? [...offered, stored] : offered;
}

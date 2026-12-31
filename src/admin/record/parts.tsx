import { useEffect, useState, type ReactNode } from "react";
import { PAYMENT_STATUS_TONE } from "../../lib/refund-state";

// Harbour · member record — the shared parts, built to design's twelfth notice
// (§43–63). The artboard source is `components/screen-record-parts.jsx` in the
// design project; this is the same vocabulary in our idiom.
//
// 🛑 THE HEADING RANK IS THE POINT OF ALL THIS (§43). Labels in one style for
// regions, foldable lists, single controls and form fields leave no hierarchy
// to read, and the page has to be parsed linearly. So there are three levels,
// and the rule that assigns them, in the order to apply it:
//
//   1. Does it label a single CONTROL?  → L3. Sentence case, sans, never mono
//      and never uppercase. This is the load-bearing half; if you keep one thing
//      from §43, keep this.
//   2. Does it head a BODY that folds, filters or scrolls? → L2, with its count.
//   3. Does it head a GROUP of two or more sections? → L1.
//
// A region is EARNED by holding two or more sections, so a new peer cannot be
// added by accident: anything new is a field inside a section or a section
// inside a region, and both are visibly subordinate.

/** L1: a region of the page. Serif, sentence case, hairline under.
 *
 *  🛑 `aside` IS FOR A MECHANISM THE READER CANNOT SEE, NOT FOR A CAPTION (§83,
 *  §138). A caption describes the region, which a reader can see: the
 *  structure, the heading and the layout tell that story, or they are what to
 *  fix. The one aside that qualifies is *Never shown to the member* on the
 *  staff-notes region: a mechanism a reader cannot see and would be harmed by
 *  getting wrong, sitting next to the thing it qualifies.
 *
 *  So the test before passing this, and it is not "does it read nicely": would
 *  the reader know this WITHOUT being told? If yes, it is a caption. `RecSection`
 *  keeps its own `aside` for a different job: "£620 IN" beside Payment history
 *  is a figure, not a sentence.
 *
 *  `action` is the region's ONE edit control, and it lives here rather than
 *  beside each field: six "Change" links down a tab, each starting wherever its
 *  value stopped, are ragged controls (§52). */
export function RecRegion({ title, aside, action }: { title: string; aside?: string; action?: ReactNode }) {
  return (
    // WRAPS rather than runs off the edge: at 375px a long head (a past event's
    // "3 attended · £225.00" beside "Issue CPD certificates…") would otherwise
    // push the page sideways.
    <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-b border-border pb-2">
      <h2 className="font-serif text-[15px] font-semibold tracking-[-0.01em] text-foreground">{title}</h2>
      <div className="flex flex-wrap items-baseline gap-3">
        {aside && <span className="text-ui-xs text-foreground-subtle">{aside}</span>}
        {action}
      </div>
    </div>
  );
}

/** L2: heads a body that folds, filters or scrolls. Mono uppercase, and in
 *  `--text-primary`, not the field labels' colour, so it reads as a header
 *  (§43). */
export function RecSection({ children, count, aside }: { children: ReactNode; count?: number | string; aside?: string }) {
  return (
    <div className="mb-2.5 flex items-baseline justify-between gap-3">
      <span className="mono text-[10.5px] uppercase tracking-[0.12em] text-foreground">
        {children}
        {count !== undefined && <span className="text-foreground-subtle"> · {count}</span>}
      </span>
      {aside && <span className="mono text-ui-xs text-foreground-subtle">{aside}</span>}
    </div>
  );
}

/** L3 — one control, one label. Sentence-case sans, never mono.
 *  `action` is pinned to a fixed 168px right-hand column so the controls that
 *  survive share one x down the tab instead of trailing their values (§52).
 *  Passing no `action` leaves the grid two columns. */
export function RecField({
  label,
  children,
  hint,
  action,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div
      // 🛑 LABEL OVER VALUE ON A PHONE, and any action full width under it (§55).
      // A label beside a value leaves ~190px, and an address does not fit in
      // 190px; a 44px control cannot share a line with one either. The desktop
      // 168px action column does not apply below sm.
      className={`grid items-baseline gap-1.5 border-b border-border py-2.5 sm:gap-4 ${
        action !== undefined ? "sm:grid-cols-[112px_1fr_168px]" : "sm:grid-cols-[112px_1fr]"
      }`}
    >
      {/* Named for the test that holds §43: a field label must never be mono
          uppercase, and that is checked against the COMPUTED style of the real
          element. A structural selector ("the first span in the grid") drifts the
          moment the markup does, and then reports the rule as broken when it is
          the selector that moved. */}
      <span data-rec-field-label className="pt-0.5 text-ui-xs font-medium text-foreground-subtle">
        {label}
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5 text-ui-sm">{children}</div>
        {hint && <p className="mt-1 text-ui-xs text-foreground-subtle">{hint}</p>}
      </div>
      {action !== undefined && <div className="mt-1.5 w-full sm:mt-0 sm:w-auto sm:justify-self-start">{action}</div>}
    </div>
  );
}

/** One bordered container, divided by hairlines. Six free-floating rules are six
 *  things; one list of six drawn as one list is honest about what it is (§46). */
export function FoldGroup({ children }: { children: ReactNode }) {
  return <div className="border border-border bg-surface">{children}</div>;
}

/**
 * A fold that says what is INSIDE it, not just how much.
 *
 * The counts are what makes folding safe, but a number in the far right corner
 * is not what the eye aims at. So every fold also carries a `summary`: a real
 * line of the section's own content, GENERATED from it, never authored. An
 * empty summary is information too, so a section with nothing worth stating
 * leaves the slot empty rather than padding it (§46).
 *
 * 🛑 `narrow` is not a style preference. The rail is ~490px, and after the caret,
 * the fixed label track and the count there are ~92px left for the summary — so
 * the wide fold truncates both the summary AND the heading. The fix is at the
 * constraint: `narrow` drops the label track and stacks the label over the
 * summary. Use it for any fold in a column under ~600px; use the wide one in the
 * record column, where the summaries have ~560px and do not clip (§47).
 */
export function RecFold({
  label,
  summary,
  count,
  first,
  narrow,
  keepMounted = false,
  open,
  onToggle,
  children,
}: {
  label: string;
  summary?: string;
  count?: number | string;
  first?: boolean;
  narrow?: boolean;
  /**
   * Render the body while folded, hidden.
   *
   * 🛑 REQUIRED for any section whose COUNT AND SUMMARY come from its own child
   * — email preferences and the audit trail each fetch their own data. Unmount
   * them when closed and the child never loads, so the heading says "…" for
   * ever and the fold hides the very thing that made folding safe. That is the
   * whole bet of §46 undone by a rendering detail.
   */
  keepMounted?: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
}) {
  const id = `fold-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div className={first ? "" : "border-t border-border"}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => onToggle(!open)}
        className={`grid w-full cursor-pointer gap-3 border-0 bg-transparent text-left text-foreground hover:bg-hover ${
          narrow ? "grid-cols-[18px_minmax(0,1fr)_auto] items-start px-3 py-2.5" : "h-11 grid-cols-[18px_minmax(0,186px)_1fr_auto] items-center px-3"
        }`}
      >
        <span className={`text-[10px] text-foreground-subtle ${narrow ? "pt-0.5" : ""}`} aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        {narrow ? (
          <span className="min-w-0">
            <span className="mono block truncate text-[10.5px] uppercase tracking-[0.12em] text-foreground">{label}</span>
            {summary && <span className="mt-1 block truncate text-ui-xs text-foreground-subtle">{summary}</span>}
          </span>
        ) : (
          <>
            <span className="mono truncate text-[10.5px] uppercase tracking-[0.12em] text-foreground">{label}</span>
            <span className="truncate text-ui-xs text-foreground-subtle">{summary}</span>
          </>
        )}
        <span className={`mono tag-value whitespace-nowrap text-ui-xs text-foreground-subtle ${narrow ? "pt-px" : ""}`}>{count}</span>
      </button>
      {(open || keepMounted) && (
        <div id={id} className={open ? "border-t border-border px-3 py-3.5" : "hidden"} hidden={!open}>
          {children}
        </div>
      )}
    </div>
  );
}

/** The at-a-glance panel. It exists so the paid-up question survives a tab
 *  change; it is NOT a summary of the record, which is why it is four rows and
 *  why "Lifetime" is not one of them — £620 already sits 200px below it in the
 *  Payments total (§51). Rows carry rules rather than nesting a card: a card on
 *  a surface of its own colour is an invisible card. */
export function GlancePanel({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <div className="border border-border bg-surface">
      {rows.map(([k, v], i) => (
        <div key={k} className={`grid grid-cols-[104px_1fr] gap-3 px-3 py-2.5 text-ui-sm ${i ? "border-t border-border" : ""}`}>
          <span className="text-ui-xs font-medium text-foreground-subtle">{k}</span>
          <span className="min-w-0">{v}</span>
        </div>
      ))}
    </div>
  );
}

/** One row of the single money ledger. Sized for the RAIL, not inherited from
 *  the record column: `84px minmax(0,1fr) auto 78px` at 12.5px with the
 *  description ellipsised on one line (§48). */
export function MoneyRow({
  date,
  what,
  detail,
  amount,
  state,
  first,
  href,
  note,
}: {
  date: string;
  what: string;
  detail?: string;
  /** A second line under the description, for what the state alone does not say. */
  note?: string;
  amount: string;
  state: string;
  first?: boolean;
  href?: string;
}) {
  const tone = PAYMENT_STATUS_TONE[state] ?? "tag-warn";
  const body = (
    <>
      <span className="mono text-ui-xs text-foreground-subtle">{date}</span>
      {/* Wraps, never truncated: the name is the point of the row, and "Ruth…"
          beside £135 does not say whose payment it is. */}
      <span className="min-w-0 break-words">
        {what}
        {detail && <span className="text-foreground-subtle"> · {detail}</span>}
      </span>
      <span className="mono tag-value text-right text-[12.5px]">{amount}</span>
      <span className="text-right">
        <span className={`tag ${tone}`}>{state}</span>
      </span>
      {note && <span className="col-start-2 col-span-3 min-w-0 break-words text-ui-xs text-foreground-subtle">{note}</span>}
    </>
  );
  const cls = `grid grid-cols-[84px_minmax(0,1fr)_auto_78px] items-center gap-2 px-3 py-2.5 text-[12.5px] ${first ? "" : "border-t border-border"}`;
  return href ? (
    <a href={href} className={`${cls} no-underline text-foreground hover:bg-hover`}>
      {body}
    </a>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** The filter row above the ledger. Chips, not headings — so sentence-case sans
 *  (§45). Client-side on the rows already loaded. */
export function LedgerFilter({
  items,
  value,
  onChange,
}: {
  items: { key: string; label: string; count: number }[];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className="mb-2.5 flex flex-wrap gap-1.5" role="group" aria-label="Filter the ledger">
      {items.map((it) => {
        const on = it.key === value;
        return (
          <button
            key={it.key}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(it.key)}
            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-ui-xs ${
              on ? "border-action bg-action-wash text-action" : "border-[var(--border-control)] text-foreground-muted hover:border-foreground-subtle"
            }`}
          >
            {it.label} {it.count}
          </button>
        );
      })}
    </div>
  );
}

/** The record's two-column grid: a RAIL of fixed reading width with the
 *  record taking whatever is left, not a ratio, so a heavy record grows the
 *  left column only and THE SPLIT CANNOT INVERT (§48). */
export const RECORD_GRID =
  // Below xl this is a flex column, so the three blocks can be REORDERED: on a
  // phone the glance panel belongs directly under the identity block, not at the
  // foot behind the whole tab body (§55). At xl it becomes the two-column grid,
  // with the record spanning both rows and the rail's two blocks stacked in the
  // second column — which is what lets the glance sit at the top of the rail
  // without a second copy of it in the DOM.
  "flex flex-col xl:grid xl:items-stretch xl:grid-cols-[minmax(0,1fr)_clamp(400px,34%,520px)] xl:grid-rows-[auto_1fr]";

/* ── WHERE THE CHOOSER HANDS OVER TO THE RAIL ─────────────────────────────
 *
 * 🛑 ONE BOUNDARY, AND IT IS `lg`. A record has two ways to reach the money
 * block, and exactly one of them must be live at any width:
 *
 *   below lg — there is no rail, so money is a CHOOSER DESTINATION (§55) and
 *              the block carries its rows.
 *   lg and up — MRTabChooser is `lg:hidden`, the desktop tab strip takes over,
 *              and the block is rail furniture carrying totals (§128).
 *
 * 🛑 The number lives here once, for the member record and the event record
 * alike. Two media queries for the same idea leave a band of widths where the
 * chooser has gone and the rail block has not arrived, so NOTHING reaches the
 * ledger, and a review of either file on its own cannot see the gap.
 *
 * The grid still turns two-column at `xl`; that is a LAYOUT question (a rail
 * needs 400px beside a record) and independent of whether the block is
 * reachable, which is why the two breakpoints differ on purpose. Between lg and
 * xl the rail is simply stacked under the record.
 */
export const RECORD_NARROW_MEDIA = "(max-width: 1023px)";

/**
 * True while the record is below `lg` — no rail, chooser instead of strip.
 *
 * Initialised from the REAL width rather than false-then-corrected: the admin is
 * a client-only island, so `window` exists at first render, and starting on the
 * wrong side would flash the desktop reading of the URL on a phone.
 */
export function useRecordNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(RECORD_NARROW_MEDIA).matches);
  useEffect(() => {
    const mq = window.matchMedia(RECORD_NARROW_MEDIA);
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return narrow;
}

/**
 * A rail block that DOUBLES as a chooser destination below `lg`: hidden there
 * unless it is the chosen destination, and always present from `lg` up.
 */
export function railDestinationClass(chosen: boolean): string {
  return chosen ? "" : "hidden lg:block";
}

/**
 * A rail block that YIELDS to the chosen destination below `lg` — the glance
 * panel, which steps aside on a phone when Money is what you asked for.
 */
export function railYieldClass(chosen: boolean): string {
  return chosen ? "hidden lg:block" : "";
}

/** The record column: below xl it follows the glance; at xl it spans both rows. */
export const RECORD_COL_PLACE = "order-2 xl:order-none xl:col-start-1 xl:row-start-1 xl:row-span-2";
/** The glance panel: FIRST on a phone, top of the rail on a desktop. */
export const RAIL_TOP_PLACE = "order-1 xl:order-none xl:col-start-2 xl:row-start-1";
/** Everything else in the rail: last on a phone, under the glance at xl. */
export const RAIL_REST_PLACE = "order-3 xl:order-none xl:col-start-2 xl:row-start-2";

/**
 * The rail's own wash.
 *
 * 🛑 `bg-recessed`, NOT `bg-sunken`. Empty column under the shorter stack is
 * not fixed by balancing the two stacks: two independent stacks never end
 * together, and chasing it makes the NEXT record look unfinished instead of
 * this one. A filled column ends where the page ends, so unequal content reads
 * as two columns rather than as one column that stopped early.
 *
 * And the wash has to be visible in BOTH themes for that to work at all: in dark
 * `--bg-sunken` is 1.044:1 against `--bg-surface`, so a rail built on it exists
 * in light mode only. The seam is a plain border that CONFIRMS the wash rather than propping
 * up an invisible one.
 */
export const RAIL_CLASS = "bg-recessed px-6 pt-5 xl:border-l xl:border-border";
/** The rail's lower block. Same wash and seam; the padding is split so the two
 *  blocks read as one column at xl and as two separate stacks on a phone. */
export const RAIL_REST_CLASS = "bg-recessed px-6 pb-8 pt-6 xl:border-l xl:border-border";
export const RECORD_COL_CLASS = "bg-surface min-w-0";

/**
 * One row of the history ledger: `date · kind · detail` (§82).
 *
 * `narrow` is the same constraint as `RecFold`'s, for the same reason: under
 * ~600px the three-column grid gives the detail about 90px and truncates every
 * row to nothing. Stacked, the KIND leads and the date and detail sit under it
 * in mono — which is also the reading order on the phone record.
 */
export function HistoryRow({
  date,
  kind,
  detail,
  first,
  narrow,
  href,
}: {
  date: string;
  kind: string;
  detail: string;
  first?: boolean;
  narrow?: boolean;
  /** A row with a DOOR — e.g. a broadcast email leads to its campaign. */
  href?: string;
}) {
  const edge = first ? "" : "border-t border-border";
  if (narrow) {
    const body = (
      <>
        <span className="block text-ui-sm text-foreground">{kind}</span>
        <span className="mono mt-0.5 block text-ui-xs text-foreground-subtle">
          {date} · {detail}
        </span>
      </>
    );
    return href ? (
      <a href={href} className={`block px-3 py-2.5 no-underline hover:bg-hover ${edge}`}>{body}</a>
    ) : (
      <div className={`px-3 py-2.5 ${edge}`}>{body}</div>
    );
  }
  const body = (
    <>
      <span className="mono whitespace-nowrap text-ui-xs text-foreground-subtle">{date}</span>
      <span className="text-foreground">{kind}</span>
      <span className="truncate text-foreground" title={detail}>{detail}</span>
    </>
  );
  // The date track fits the longest `fullDate`, "Wed 30 Sept 2026", on one
  // line.
  const cls = `grid grid-cols-[120px_116px_minmax(0,1fr)] items-center gap-2 px-3 py-2.5 text-ui-sm ${edge}`;
  return href ? (
    <a href={href} className={`${cls} no-underline hover:bg-hover`}>{body}</a>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/**
 * THE history ledger: one list, newest first, kinds as filter chips (§82).
 *
 * 🛑 ONE LIST, like Payments (§45): the unfiltered list IS the timeline, and
 * staff edits are the "Record changes" CHIP (history of the record rather than
 * of the member, which is a filter, not a second list). Do not add a second
 * list or a fold that summarises this one: one staff edit would then appear
 * several times over.
 */
export function HistoryLedger({
  rows,
  filters,
  value,
  onChange,
  narrow = false,
  loading = false,
}: {
  rows: { id: string; date: string; kind: string; detail: string; href?: string }[];
  filters: { key: string; label: string; count: number }[];
  value: string;
  onChange: (key: string) => void;
  narrow?: boolean;
  loading?: boolean;
}) {
  if (loading) return <div className="text-ui-sm text-foreground-subtle">Loading…</div>;
  return (
    <>
      <LedgerFilter items={filters} value={value} onChange={onChange} />
      {rows.length === 0 ? (
        <p className="border border-dashed border-border px-3 py-4 text-ui-xs text-foreground-subtle">Nothing of that kind.</p>
      ) : (
        <FoldGroup>
          {rows.map((r, i) => (
            <HistoryRow key={r.id} first={i === 0} narrow={narrow} date={r.date} kind={r.kind} detail={r.detail} href={r.href} />
          ))}
        </FoldGroup>
      )}
    </>
  );
}

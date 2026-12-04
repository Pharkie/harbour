import type { ReactNode } from "react";

// The shared "tick rows → act" bar, consistent across every admin list. Dark
// ("black") bar, sticky to the top of the list so it stays on screen no matter
// where you ticked or how far you've scrolled. Renders nothing when nothing's
// selected. The list passes its own action controls as children; `panel` is for
// expandable content (e.g. the People email composer) shown under the actions.
//
// 🛑 BOTH CONTROLS TAKE THE 44px FLOOR BELOW `lg` (§61), at the component
// rather than per caller: `min-h-11` with `h-auto`, matching what `.btn-sm`
// does at the token in global.css and for the same reason.
//
// ds/patterns.html, Bulk actions: the bar is `--chrome` in both themes and sits
// IN the page, so it has no shadow (ds/space.html, e0). Its buttons are square,
// as every button is, outlined in `--chrome-line`. Text on it takes the chrome
// tokens, never a theme token: `--danger` and `--text-subtle` are dark in the
// light theme and vanish on the bar.

export function BulkBar({ count, onClear, summary, children, panel }: { count: number; onClear: () => void; summary?: ReactNode; children: ReactNode; panel?: ReactNode }) {
  if (count === 0) return null;
  return (
    <div className="sticky top-0 z-20 mx-7 my-3 rounded bg-chrome px-[18px] py-3 text-chrome-fg">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="text-ui-sm">
          <span className="font-medium">{count} selected</span>
          {summary ? <span className="text-[var(--chrome-dim)]"> · {summary}</span> : null}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {children}
          <button type="button" onClick={onClear} className="px-3 py-1.5 text-ui-xs text-[var(--chrome-dim)] hover:text-chrome-fg min-h-11 pointer-fine:min-h-auto">Clear</button>
        </div>
      </div>
      {panel}
    </div>
  );
}

/** A consistent action button for the bar (a `--chrome-line` outline on the dark bar). */
export function BulkBtn({ onClick, children, disabled, danger }: { onClick: () => void; children: ReactNode; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`border border-[var(--chrome-line)] px-3 py-1.5 text-ui-xs hover:bg-[var(--chrome-field)] disabled:opacity-50 min-h-11 pointer-fine:min-h-auto ${danger ? "text-[var(--chrome-danger)]" : "text-chrome-fg"}`}
    >
      {children}
    </button>
  );
}

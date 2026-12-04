import type { KeyboardEvent, ReactNode } from "react";

// The standard admin list search bar: a full column-width row above the
// results (spanning the whole content column, not tucked top-right), with an
// inline clear (×) button and an optional "Clear filters" affordance. Used by
// People, Events, Donations and Journal so the pattern can't drift. Keyboard
// navigation is wired by the caller via onKeyDown (↓ browse, ↵ open, Esc clear).
export function ListSearchBar({
  value,
  onChange,
  onKeyDown,
  label,
  placeholder,
  hasFilters = false,
  onClearFilters,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  /**
   * 🛑 THE ACCESSIBLE NAME, AND IT IS NOT THE PLACEHOLDER. This was
   * `aria-label={placeholder}`, which named the Events filter
   * "⌕  Filter by title or location…  (↓ to browse, ↵ to open)" — a magnifier
   * glyph, an ellipsis and two keyboard hints, read aloud, as the field's NAME.
   * A placeholder hints at what to type; a name says which control this is, and
   * docs/copy-style.md's "don't make me read" governs what a screen reader says
   * as much as what the screen shows.
   *
   * REQUIRED rather than defaulting back to `placeholder`, because a default is
   * how the defect returns: nine lists share this component, and a silent
   * fallback lets the tenth re-introduce it with no diff to see.
   *
   * That name also cost five gates. Playwright's `getByLabel` matches a
   * SUBSTRING, so `getByLabel("Title")` on the create page matched the events
   * LIST filter — the mechanism is in docs/backlog.md § "Event-title ghost",
   * occurrence 5. Keep these short and about the list, not about the fields
   * being searched.
   */
  label: string;
  /** The hint shown IN the empty field. Free to be long and to carry the ⌕ and
   *  the keyboard hints; it is not the accessible name. See `label`. */
  placeholder: string;
  /** Show the "Clear filters" button (caller decides when any facet is active). */
  hasFilters?: boolean;
  onClearFilters?: () => void;
  /** Optional extra controls (e.g. a sort dropdown) rendered inline, right of the input. */
  children?: ReactNode;
}) {
  return (
    // 🛑 `bg-surface`, NOT `bg-recessed` — and it is the TAB METAPHOR, not a
    // preference. This row sits directly under HarbourTabs, whose live tab is
    // lifted onto --bg-surface and paints out the strip's rule so the tab opens
    // into the page below it. On a recessed band that white tab would connect to
    // a cream page, the fold would stop a pixel below the strip, and the "lifted"
    // tab would read as a sticker. The same wash would also tie the row sideways
    // to the RAIL — the same token, one hairline apart — when it belongs to the
    // list underneath it, not to the column beside it.
    //
    // The bottom rule is what separates the row from the rows, since the fill
    // does not. Everything inside keeps its own border and so
    // stays a defined control on the shared ground — `.field` is
    // --bg-surface + --border-control in BOTH themes by design (DS "Space &
    // surfaces": an input on the ground is the border's job, never a lighter
    // fill, which in dark reads as a disabled button).
    //
    // The rail keeps --bg-recessed and should: it is a different COLUMN, which
    // is exactly what its wash is saying.
    <div className="flex flex-wrap items-center gap-2.5 border-b border-border bg-surface px-7 py-3">
      <div className="relative min-w-[200px] flex-1">
        <input
          type="search"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label={label}
          className="field w-full bg-surface pr-8 [&::-webkit-search-cancel-button]:appearance-none"
          placeholder={placeholder}
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange("")}
            aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 text-foreground-subtle hover:text-primary"
          >
            ×
          </button>
        )}
      </div>
      {children}
      {hasFilters && onClearFilters && (
        <button type="button" onClick={onClearFilters} className="btn btn-ghost px-3 py-1.5 text-ui-xs">
          Clear filters
        </button>
      )}
    </div>
  );
}

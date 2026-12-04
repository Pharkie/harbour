/**
 * A list's sortable column head (design-source ds/patterns.html, "Sorting"):
 * the whole head is the button, and one arrow, on the sorted column only, in
 * teal-700 (`--action`, which dark mirrors to its light step).
 *
 * 🛑 THE SORT STATE IS IN THE BUTTON'S NAME, NOT IN `aria-sort`. `aria-sort` is
 * a column header's attribute, and a column header needs a table or grid
 * around it. Harbour's lists are grids of divs whose rows are links and
 * buttons, so the attribute has no table to sit in: on the button it is
 * invalid, and a screen reader ignores it. Where a list is a real `<table>`,
 * `aria-sort` goes on its `<th>`.
 *
 * The head is 44px tall unless the pointer is a mouse (ds/space.html,
 * "Density"): a tablet held sideways shows the columns and is still a finger.
 * Its header row aligns its cells by centre or baseline, so a plain head
 * beside it stays level, and drops its padding unless the pointer is a mouse,
 * so the row is the head's 44px rather than 44px plus padding.
 */
export type SortDir = "asc" | "desc";

export function SortHeader({
  label,
  dir,
  onSort,
  align = "left",
}: {
  label: string;
  /** The direction when this column is the sorted one, else null. */
  dir: SortDir | null;
  onSort: () => void;
  align?: "left" | "right";
}) {
  const state = dir ? `, sorted ${dir === "asc" ? "ascending" : "descending"}` : "";
  return (
    <button
      type="button"
      onClick={onSort}
      aria-label={`Sort by ${label}${state}`}
      className={`col-head flex min-h-11 items-center gap-1 hover:text-primary pointer-fine:min-h-auto ${align === "right" ? "justify-end" : ""} ${dir ? "text-foreground" : ""}`}
    >
      {label}
      {dir && (
        <span aria-hidden="true" className="text-action">
          {dir === "asc" ? "▲" : "▼"}
        </span>
      )}
    </button>
  );
}

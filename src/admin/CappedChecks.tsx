import { useState } from "react";

import { facetView } from "../lib/facets.js";

// The admin (React) counterpart of the site's long-list cap: a checkbox group that
// shows the first FACET_LIMIT options, then a "More (N)" button reveals the rest —
// the same FACET_LIMIT + facetView the facet rails and the public profile form use,
// so the front-and-back-end standard can't drift (see docs/facets.md). A ticked
// option past the cut stays visible. Each option and More (N) is 44px unless the
// pointer is a mouse.
export function CappedChecks({
  options,
  isChecked,
  onToggle,
}: {
  options: string[];
  isChecked: (o: string) => boolean;
  onToggle: (o: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { visible, hidden } = facetView(
    options.map((o) => ({ value: o, selected: isChecked(o) })),
    { open },
  );
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0 pointer-fine:gap-y-1.5">
      {visible.map((o) => (
        <label key={o.value} className="flex min-h-11 items-center gap-1.5 text-ui-sm pointer-fine:min-h-0">
          <input type="checkbox" checked={o.selected} onChange={() => onToggle(o.value)} /> {o.value}
        </label>
      ))}
      {hidden.length > 0 && (
        <button type="button" className="min-h-11 text-ui-xs text-primary hover:underline pointer-fine:min-h-0" onClick={() => setOpen(true)}>
          More ({hidden.length})
        </button>
      )}
    </div>
  );
}

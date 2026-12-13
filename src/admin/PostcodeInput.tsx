import { useEffect, useId, useRef, useState } from "react";

import { isCompletePostcode, lookupPostcode, searchPostcodes, shouldSuggest, type PostcodeDetail } from "../lib/postcode-lookup";
import { normalisePostcode } from "../lib/work-locations";

// Postcode type-ahead for the admin island. The public-site equivalent is
// src/components/site/PostcodeCombobox.astro; both drive off lib/postcode-lookup.ts,
// so the endpoints, the two-character floor and the town derivation are decided
// once for staff and members alike.
//
// Note it takes the same `className` the surrounding editors use for a plain
// <input>, because that is what it replaces — a drop-in, so no call site has to
// grow a layout of its own.

/** Long enough that typing a postcode straight through costs one request, not six. */
const DEBOUNCE_MS = 200;

export function PostcodeInput({
  id,
  value,
  onChange,
  onResolved,
  className,
  placeholder = "Postcode",
  disabled = false,
  ariaLabel = "Postcode",
}: {
  /**
   * Set this when a real <label htmlFor> points at the field, which then names
   * it — an aria-label would override that label, so passing an id suppresses it.
   * Leave unset for the placeholder-only fields in a grid of address boxes.
   */
  id?: string;
  value: string;
  onChange: (postcode: string) => void;
  /**
   * Called after a suggestion is picked, with the town and centroid for it.
   * Supply this only if the call site has somewhere to put them — it costs a
   * second request, so a form with no town field shouldn't ask for one.
   */
  onResolved?: (detail: PostcodeDetail) => void;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const listId = useId();
  const [options, setOptions] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // A picked postcode can resolve immediately. Only typing needs the debounce.
  const picked = useRef<string | null>(null);
  // Held in a ref: every call site passes an inline arrow, so depending on it
  // directly would restart the debounce on each render of the surrounding editor.
  const resolve = useRef(onResolved);
  resolve.current = onResolved;

  useEffect(() => {
    const selected = picked.current === value;
    picked.current = null;
    setOptions([]);
    setOpen(false);
    setActive(-1);
    const suggest = !selected && shouldSuggest(value);
    if (!suggest && (!resolve.current || (!selected && !isCompletePostcode(value)))) return;

    // The reply belongs to this value in this editor. Clearing the box,
    // changing the postcode or closing the editor invalidates it immediately.
    const controller = new AbortController();
    const { signal } = controller;
    const request = async () => {
      try {
        if (suggest) {
          const found = await searchPostcodes(value, { signal });
          if (signal.aborted) return;
          setOptions(found);
          setOpen(found.length > 0);
        } else {
          const detail = await lookupPostcode(value, { signal });
          if (!signal.aborted && detail) resolve.current?.(detail);
        }
      } catch {
        /* superseded, or the service is unreachable — leave the field alone */
      }
    };
    const timer = selected ? undefined : setTimeout(request, DEBOUNCE_MS);
    if (selected) void request();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value]);

  const close = () => {
    setOpen(false);
    setActive(-1);
  };

  const commit = (postcode: string) => {
    picked.current = postcode;
    onChange(postcode); // already canonically spaced by the API
    close();
  };

  return (
    <div className="relative">
      <input
        id={id}
        className={className}
        value={value}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-opt-${active}` : undefined}
        aria-label={id ? undefined : ariaLabel}
        autoComplete="off"
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && options.length > 0) {
            e.preventDefault();
            setOpen(true);
            setActive((a) => (a + 1) % options.length);
          } else if (e.key === "ArrowUp" && options.length > 0) {
            e.preventDefault();
            setActive((a) => (a - 1 + options.length) % options.length);
          } else if (e.key === "Enter") {
            const chosen = options[active];
            if (open && active >= 0 && chosen) {
              e.preventDefault();
              commit(chosen);
            }
          } else if (e.key === "Escape") {
            if (open) {
              e.stopPropagation(); // the first Escape closes the list, not the panel
              close();
            }
          }
        }}
        onBlur={() => {
          if (value.trim()) {
            const tidy = normalisePostcode(value);
            if (tidy !== value) onChange(tidy);
          }
          close();
        }}
      />
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Matching postcodes"
          className="absolute left-0 right-0 z-20 mt-1 max-h-64 overflow-auto rounded-(--radius-lg) border border-border bg-surface py-1 shadow-(--shadow-e2)"
        >
          {options.map((postcode, i) => (
            <li
              key={postcode}
              id={`${listId}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              className="cursor-pointer px-3 py-2 text-ui hover:bg-hover aria-selected:bg-accent aria-selected:text-primary"
              onMouseDown={(e) => {
                e.preventDefault(); // keep focus; fires before blur
                commit(postcode);
              }}
            >
              {postcode}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

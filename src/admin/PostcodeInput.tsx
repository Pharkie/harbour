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
  // Picking a suggestion changes `value`, which would otherwise re-open the list
  // with the thing that was just chosen.
  const skipNext = useRef(false);
  /** The last value we asked the API about, so a re-render doesn't ask again. */
  const resolvedFor = useRef("");
  // Held in a ref: every call site passes an inline arrow, so depending on it
  // directly would restart the debounce on each render of the surrounding editor.
  const resolve = useRef(onResolved);
  resolve.current = onResolved;
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => {
    if (skipNext.current) {
      skipNext.current = false;
      return;
    }
    if (!shouldSuggest(value)) {
      setOptions([]);
      setOpen(false);
      // A postcode typed out in full is the same intent as picking one from the
      // list — most people know their own and never see a suggestion.
      if (resolve.current && isCompletePostcode(value) && value !== resolvedFor.current) {
        const timer = setTimeout(() => {
          resolvedFor.current = value;
          void lookupPostcode(value)
            .then((detail) => detail && resolve.current?.(detail))
            .catch(() => {
              /* the postcode still saves; only the offered town is lost */
            });
        }, DEBOUNCE_MS);
        return () => clearTimeout(timer);
      }
      return;
    }
    const timer = setTimeout(() => {
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      searchPostcodes(value, { signal: controller.signal })
        .then((found) => {
          if (controller.signal.aborted) return;
          setOptions(found);
          setOpen(found.length > 0);
          setActive(-1);
        })
        .catch(() => {
          /* superseded, or the service is unreachable — leave the field alone */
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);

  // An editor can be closed mid-lookup; don't resolve into an unmounted tree.
  useEffect(() => () => inFlight.current?.abort(), []);

  const close = () => {
    setOpen(false);
    setActive(-1);
  };

  const commit = (postcode: string) => {
    skipNext.current = true;
    resolvedFor.current = postcode;
    onChange(postcode); // already canonically spaced by the API
    close();
    if (!onResolved) return;
    void lookupPostcode(postcode)
      .then((detail) => {
        if (detail) onResolved(detail);
      })
      .catch(() => {
        /* the postcode still saves; only the offered town is lost */
      });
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

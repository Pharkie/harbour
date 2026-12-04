import { useEffect, useRef, useState } from "react";

import type { TabItem } from "../HarbourTabs";

// A record's tab control BELOW lg, the member's and the event's (design §55,
// §59, §62, §63).
//
// 🛑 FOUR TABS DO NOT FIT A 390px STRIP. "Contact details / Membership /
// Find a therapist / History" is too much label once padded, so a strip either
// scrolls sideways (hiding the option you did not pick, which is the one thing
// a tab bar is for) or truncates names that were chosen word by word. Neither
// is acceptable, so the mechanism changes rather than the labels. The rule:
// 2–3 tabs of one short word each keep a strip; four or more, or any long
// label, become this.
//
// 🛑 IT IS NAVIGATION, SO IT WEARS THE NAVIGATION COLOUR (§59): in Harbour
// navigation is the dark chrome, in both themes. A light control on a light
// page, its menu told apart by a shadow, says nothing about moving you around
// the record, and a shadow is not a signal in dark.
//
// 🛑 AND IT OPENS DOWNWARDS. A control with a down arrow on it must open
// downwards: a panel rising from the opposite edge contradicts the affordance
// you just tapped. THE MENU IS A DROPDOWN, NOT A SHEET, AND IT CONTAINS TABS
// ONLY: rare acts folded in beside the tabs make choosing a tab a list that
// fills the screen.

export function MRTabChooser({
  items,
  value,
  onChange,
  open,
  onOpenChange,
  backHref,
  backLabel = "People",
  onBack,
}: {
  /** The four tabs plus Payments, which is a destination on a phone because the
   *  rail it lives in does not exist here (§55). */
  items: TabItem[];
  value: string;
  onChange: (key: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  backHref: string;
  /** Where back goes, in words (the event record's is "Events"): the chooser is
   *  the record pattern, not the member record's alone. */
  backLabel?: string;
  onBack: () => void;
}) {
  const current = items.find((t) => t.key === value) ?? items[0]!;
  const menuRef = useRef<HTMLDivElement>(null);
  /** The roving index. A `role="menu"` announces a keyboard contract, and
   *  plain tab stops would break it: ↓ doing nothing, a menu promised and a
   *  list handed over. The pattern is RichText's InsertMenu (docs/keyboard.md):
   *  ↓/↑ move, Home/End jump, focus follows the index, Tab closes on its way
   *  out. It opens ON the current tab rather than the first: the menu is "where
   *  am I, where can I go". */
  const [active, setActive] = useState(0);
  const openAt = () => {
    setActive(Math.max(0, items.findIndex((t) => t.key === value)));
    onOpenChange(true);
  };

  // Esc closes and hands focus back to the control, so a keyboard user is not
  // left tabbing behind an open panel.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onOpenChange(false);
        document.getElementById("mr-tab-chooser")?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  // Focus follows the active item, so the arrows are announced rather than
  // moving a highlight focus never left the button for.
  useEffect(() => {
    if (open) menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[active]?.focus();
  }, [open, active]);

  const onMenuKey = (e: React.KeyboardEvent) => {
    const keys: Record<string, number | undefined> = {
      ArrowDown: (active + 1) % items.length,
      ArrowUp: (active - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    const next = keys[e.key];
    if (next !== undefined) {
      e.preventDefault();
      setActive(next);
      return;
    }
    // Tab leaves the menu, so the menu goes with it — every other item is
    // tabIndex -1, so without this the panel is left hanging open behind
    // whatever focus moved to.
    if (e.key === "Tab") onOpenChange(false);
  };

  return (
    // 🛑 --chrome-2, NOT a second --chrome bar (§62): full chrome would stack
    // two black bars and make the sub-bar as loud as the application header
    // above it. In dark this tone sits only 1.1:1 from the record ground,
    // which is a DELIBERATE exception to "fix the wash, not the border": the
    // room between --chrome and the ground is narrow and spending it on the
    // header-to-sub-bar step is the right call. Hence the light hairline
    // underneath, which reads clearly on a dark ground.
    <div
      className="relative flex items-center gap-2 px-4 lg:hidden"
      style={{ background: "var(--chrome-2)", borderBottom: "1px solid var(--chrome-2-line)" }}
    >
      {/* `hm-control` sizes it as a tap target (§61). The colour is inline
          because .hm-control sets size, not colour. */}
      <a
        href={backHref}
        onClick={(e) => {
          e.preventDefault();
          onBack();
        }}
        className="hm-control shrink-0 text-ui-sm no-underline"
        style={{ color: "var(--chrome-fg)" }}
      >
        ← {backLabel}
      </a>

      {/* One tab is nothing to choose: the bar keeps its way back only (the
          Events admin's record is History alone). */}
      {items.length > 1 && (
        <>
          <button
            id="mr-tab-chooser"
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls="mr-tab-menu"
            // 🛑 A MARGIN IS NOT A SPACE (§90). The count is a separate element so
            // it can be mono and dimmed, and `ml-1.5` separates the two on screen
            // while contributing NOTHING to the accessible name, which would read
            // "History70". HarbourTabs uses a literal text node; here the label and
            // count are flex siblings under `justify-between`, where a stray text
            // node becomes a third flex item, so the name is stated instead. The
            // record's tabs pass no count, but the component is general.
            aria-label={current.count !== undefined ? `${current.label} ${current.count}` : undefined}
            onClick={() => (open ? onOpenChange(false) : openAt())}
            onKeyDown={(e) => {
              if (e.key !== "ArrowDown" || open) return;
              e.preventDefault();
              openAt();
            }}
            className="flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-2 rounded px-3 text-ui-sm"
            style={{ background: "var(--chrome-field)", border: "1px solid var(--chrome-line)", color: "var(--chrome-fg)" }}
          >
            <span className="min-w-0 truncate">
              {current.label}
              {current.count !== undefined && <span className="mono ml-1.5 text-ui-xs opacity-70">{current.count}</span>}
            </span>
            {/* Rotates, so the control says which way it opens. */}
            <span aria-hidden="true" className={`shrink-0 text-ui-xs transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
          </button>

          {open && (
            <>
              {/* Tapping away closes it. A real button, so it is not a div carrying
                  handlers that the keyboard cannot reach. */}
              <button type="button" aria-hidden tabIndex={-1} className="fixed inset-0 z-30 cursor-default" onClick={() => onOpenChange(false)} />
              {/* 🛑 A PANEL, NOT A BAND (§63). Full-bleed and square reads as one
                  more stripe of furniture rather than something floating over the
                  record. Painted --chrome, a step DARKER than the bar it drops from,
                  which makes it the deepest layer on screen and is what buys the
                  separation in dark (1.23:1 against the record ground, where the
                  bar's own tone manages 1.1). The inset, the hairline and the shadow
                  do the rest; there is no bigger number to chase here. */}
              <div
                ref={menuRef}
                id="mr-tab-menu"
                role="menu"
                aria-label="Record sections"
                tabIndex={-1}
                onKeyDown={onMenuKey}
                className="absolute inset-x-3 z-40 overflow-hidden rounded-(--radius-lg)"
                style={{
                  top: "calc(100% + 6px)",
                  background: "var(--chrome)",
                  border: "1px solid var(--chrome-2-line)",
                  boxShadow: "var(--shadow-e2)",
                }}
              >
                {items.map((t, i) => {
                  const on = t.key === value;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      role="menuitem"
                      tabIndex={i === active ? 0 : -1}
                      // The same §90 fix as the trigger above: label and count are
                      // separate elements, so the name is stated rather than
                      // inherited from adjacent text.
                      aria-label={t.count !== undefined ? `${t.label} ${t.count}` : undefined}
                      onClick={() => {
                        onChange(t.key);
                        onOpenChange(false);
                      }}
                      className="flex min-h-[44px] w-full items-center justify-between gap-3 px-3.5 text-left text-ui-sm"
                      style={{
                        // 🛑 --teal-400, NOT --action. Chrome is dark in both
                        // themes and light-theme --action is teal-700, which is
                        // unreadable on it. This applies to anything on chrome.
                        background: on ? "var(--chrome-field)" : "transparent",
                        color: on ? "var(--teal-400)" : "var(--chrome-fg)",
                        borderLeft: on ? "2px solid var(--teal-400)" : "2px solid transparent",
                      }}
                    >
                      <span className="min-w-0 truncate">{t.label}</span>
                      {t.count !== undefined && <span className="mono shrink-0 text-ui-xs opacity-70">{t.count}</span>}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

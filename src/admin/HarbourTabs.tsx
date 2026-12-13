import { useId, type KeyboardEvent } from "react";

// Harbour's ONE tab strip (design §50, §64). Three strips — a desktop
// underline, a scrolling mobile one, and the record's lifted tabs — were three
// drawings of one mechanism; this is the mechanism.
//
// 🛑 ONE SHARED COMPONENT, AND IT LIVES HERE RATHER THAN IN `record/`, so
// every screen picks it up. Hand-rolled strips (lifted tabs, two underlines, a
// segmented pill, a left-rail nav list doing the same job) are four drawings
// of one mechanism.
//
// 🛑 TABS ARE FOR ONE THING SEEN SEVERAL WAYS. SAVED VIEWS ARE FOR MANY THINGS
// SLICED (§66). A population slice — Former members, Archived, Other contacts
// — is a saved view, never a tab, or the same slices end up drawn twice and
// "Former members" is a tab on one screen and a view on another. The screens
// below each show one thing several ways:
//   · the member record — four views of one person
//   · the journal       — Issues / Articles
//   · the events list   — Upcoming / Past
//   · the people list   — List / Map
//   · emails            — Campaigns / System emails
//
// The treatment is loud on purpose. A 2px underline on 13.5px text is right for
// a strip users already expect, and Harbour has no tabs anywhere else — so this
// one is drawn AS tabs: the strip sits on the recessed wash, the live tab is
// lifted onto the surface with a border on three sides, its bottom border
// painted out in the surface colour and pulled down 1px so it breaks the strip's
// rule, plus a 2px action inset along its top edge.

export type TabItem = {
  key: string;
  label: string;
  /** Shown after the label, in mono. */
  count?: number | string;
  /** The id of the panel this tab controls, when the screen renders one.
   *  OMITTED, not guessed: `aria-controls` pointing at an element that does not
   *  exist is worse than none — it tells a screen reader there is a region to
   *  jump to and then there is not. The record renders `tabpanel-<key>`; the
   *  list screens swap their body in place and have no panel element, so they
   *  pass nothing. */
  panelId?: string;
  /** A single glyph before the label — People's List / Map, where the pair is
   *  two ways of looking at the same result set and the icon is what says so at
   *  a glance. Not decoration: a tab that needs an icon to be understood has the
   *  wrong LABEL, so this is for reinforcing a label that already works. */
  icon?: string;
  // 🛑 There is no `aside` (§83): no one-line caption doubling as the region
  // head and the hover title. The tab NAME does that job or the name is wrong;
  // a caption would be the help file baked into the strip.
};

export function useTabKeys<T extends string>(keys: readonly T[], value: T, onChange: (value: T) => void) {
  // Roving focus: ← → move between tabs, Home/End jump to the ends. Without it
  // a tab strip is a row of buttons you have to Tab through one at a time, which
  // is the thing the ARIA pattern exists to avoid (docs/keyboard.md).
  // 🛑 IDS ARE SCOPED PER STRIP. They were `tab-<key>` globally, which is a
  // collision waiting for the first screen that shows two strips (or a strip
  // beside the record's mobile chooser, which renders the same keys). useId
  // gives each instance its own namespace and costs nothing.
  const uid = useId();
  const tabId = (key: string) => `${uid}-tab-${key}`;

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = keys.indexOf(value);
    let next: T;
    switch (e.key) {
      case "ArrowRight": next = keys[(i + 1) % keys.length]!; break;
      case "ArrowLeft": next = keys[(i + keys.length - 1) % keys.length]!; break;
      case "Home": next = keys[0]!; break;
      case "End": next = keys[keys.length - 1]!; break;
      default: return;
    }
    e.preventDefault();
    onChange(next);
    document.getElementById(tabId(next))?.focus();
  };
  return (key: T) => ({
    id: tabId(key),
    tabIndex: key === value ? 0 : -1,
    "aria-selected": key === value,
    onClick: () => onChange(key),
    onKeyDown,
  });
}

export function HarbourTabs({
  items,
  value,
  onChange,
  label,
}: {
  items: TabItem[];
  value: string;
  onChange: (key: string) => void;
  label: string;
}) {
  const tabProps = useTabKeys(items.map((t) => t.key), value, onChange);

  // 🛑 NO `overflow-x-auto`. §64 is explicit: "sideways-scrolling nav hides
  // the option you did not pick, which is the one thing a tab bar is for."
  // The rule instead is a mechanism threshold, not a style: two or three short
  // labels (the lists' Upcoming / Past, List / Map) stay a strip at every width;
  // a record's four or more ("Contact details", "Membership", "Find a
  // therapist", "History") are a strip from `lg` and the record's chooser
  // (MRTabChooser) below it. If the labels do not fit, THAT is the signal to
  // change mechanism, never to truncate or scroll.
  return (
    <div role="tablist" aria-label={label} className="flex gap-0.5 border-b border-border bg-recessed px-5 pt-2.5">
      {items.map((t) => {
        const on = t.key === value;
        return (
          <button
            key={t.key}
            {...tabProps(t.key)}
            role="tab"
            type="button"
            aria-controls={t.panelId}
            // 🛑 44px UNLESS THE POINTER IS A MOUSE (ds/space.html): a tab
            // strip is the most-tapped control on the screen. With a mouse the
            // strip keeps its own, denser height.
            // 🛑 MIN-HEIGHT ONLY, NEVER `flex`: a button centres its content
            // by itself, and as a flex item "Articles " loses its trailing
            // space, so the count welds on: "Articles6".
            className={`relative -mb-px cursor-pointer whitespace-nowrap px-4 py-2.5 text-[14px] min-h-11 pointer-fine:min-h-auto ${
              on
                ? "rounded-t-[3px] border border-b-surface border-border bg-surface font-semibold text-foreground shadow-[inset_0_2px_0_var(--action)]"
                : "border border-transparent text-foreground-subtle hover:text-foreground"
            }`}
          >
            {t.icon && <span aria-hidden="true" className="mr-1.5 text-foreground-subtle">{t.icon}</span>}
            {t.label}
            {/* 🛑 THE SPACE IS LOAD-BEARING. Margin separates them on screen but
                not in the ACCESSIBLE NAME, so this tab announced itself as
                "Articles21" — one word, to a screen reader, with the count
                welded to the label. The old hand-rolled strips had a literal
                space and read "Articles 21".

                It also broke eight e2e specs at once, all matching `/^Articles\b/`:
                there is no word boundary between "s" and "2". That is the good
                kind of test failure — it caught a real defect in the rendered
                name rather than a cosmetic difference. */}
            {t.count !== undefined && (
              <>
                {" "}
                <span className="mono text-ui-xs font-normal text-foreground-subtle">{t.count}</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

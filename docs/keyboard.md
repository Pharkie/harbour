# Keyboard interaction

Harbour is keyboard-first. Every interactive surface must be operable without a
mouse, and the patterns below should stay consistent across the public site and
the admin so the two feel of a piece.

**Principle:** keyboard affordances are part of "done", not a follow-up. When you
add or change an interactive surface (a list, a form, a custom widget), wire the
keyboard behaviour *and* extend the e2e coverage in the same change — see
[Tests](#tests) below.

## Global

| Key | Behaviour |
| --- | --- |
| `Tab` / `Shift+Tab` | Move between all interactive elements in DOM order. No positive `tabindex` anywhere. |
| `Enter` | Submit the focused form / activate the focused link or button. |
| `Space` | Activate the focused button / toggle a checkbox or radio. |
| `Esc` | Close the open menu, drawer, or inline editor. |

Focus is always visible (`focus-visible` ring); we never remove outlines without
replacing them.

## Search bars (the standard)

Every list search box uses the **same keys**, front and back end — the public
"Find a therapist" directory and every admin list (People, Events, Donations,
Journal, Emails, Emails → System emails) — so the two feel of a piece:

| Key | In the search box | In the results |
| --- | --- | --- |
| `↓` | Move into the results (first row). | Next row. |
| `↑` | — | Previous row; from the first, back to the box. |
| `Home` / `End` | — | First / last row. |
| `Enter` | Open the first/highlighted result. (A postcode in the Find a therapist box submits to rank by distance instead.) | Open the focused row. |
| `Esc` | **Clear the search.** | Clear the search and return to the box. |
| `Tab` | Leaves the search — focus is never trapped. | |

The text filters **instantly** as you type (no per-keystroke reload), and a `✕`
clear button appears once the box has text (it also clears on `Esc`). Admin lists
implement this with `useRowKeyboard` (`onSearchKey`) + `ListSearchBar`; the public
Find a therapist page mirrors it in a small inline script — the rows there are real links (for
SEO / no-JS), so `↓` moves *focus* rather than a highlight, but the keys mean the
same thing.

## Public site

- **Forms submit on `Enter`.** Every form has a real `<button type="submit">`, so
  pressing `Enter` from any field submits. This includes the homepage
  "find a therapist" box (→ `/find-a-therapist?q=…`), the Find a therapist search, the journal
  archive search, sign-in, join, password reset, and contact.
- **"Find a therapist" results list** (`/find-a-therapist`): the search box filters the
  rows instantly (see [Search bars](#search-bars-the-standard)) — `↓` into the
  results, `↑`/`↓`/`Home`/`End` to move, `Enter` opens, `Esc` clears. Each row is a
  single whole-row link, so `Tab`/`Enter` also work directly.
- **Find a therapist map view**: result cards are real buttons; focusing a card
  highlights its map marker (focus is synced to hover). The "View →" inside a
  card is a link to the profile.
- **Event booking**: the booking panel is a form — `Enter` from the name/email
  field books. Ticket tiers are radio buttons (arrow keys to choose).
  On a phone the panel is a **bottom sheet** behind a pinned bar (the panel is
  508px tall, so its Book button was otherwise 1.7 screens down). The bar is a
  real button with `aria-expanded` / `aria-controls`, like the mobile nav; the
  open sheet is a `role="dialog"` with `aria-modal`; `Esc` closes it and returns
  focus to the bar. The closed sheet is `visibility:hidden`, which is what keeps
  it out of the tab order — `Tab` from the bar must never land inside it.
- **Type-ahead pickers in a dialog** (`TypeAhead.tsx`): `Esc` closes the
  suggestion menu and a second `Esc` closes the dialog — the combobox contract,
  and right whenever the reader opened the menu. 🛑 **A menu that opened ITSELF
  is not something to dismiss.** Move to… and Add to menu… are
  `focusOnMount` + `suggestOnEmpty`, so they open with the list already
  down, and the first press was being spent on a list nobody asked for. With
  nothing typed and the highlight never moved, `Esc` now goes straight through
  to `Dialog` — one press, and the focus-return to the trigger comes with it.
  Type anything or press `↓` and the two-press contract is back.
- **Country combobox** (account profile, `CountryCombobox.astro`): a WAI-ARIA
  combobox — `↓` opens/moves the list, `↑` moves, `Enter` selects the active option,
  `Esc` closes. Progressive enhancement over a native `<select>` (the no-JS fallback
  + the submitted value), so it works without JS; the input carries an `aria-label`
  (there's no associated `<label>`). Other long option lists are plain checkboxes
  with a `<details>` "More" expander (`CheckboxGroupCapped`), keyboard-native.
- **Mobile nav**: the hamburger is a `<summary>` and the drawer is its
  `<details>` — `Tab` to it, `Enter`/`Space` opens and closes, and the expanded
  state is native (no hand-rolled `aria-expanded` to go stale). It was a `<button>`
  toggling a `hidden` class, which meant the whole nav was unreachable below `lg`
  with scripting off; `<details>` needs no script, so there is nothing to fail.
  `Esc` also closes it, from the same header listener as the account menu — an
  enhancement on top, not the mechanism.
- **Article figures** (the picture box, `FigureViewer.astro`): each figure has a
  real "Enlarge figure N" button (shown on focus); `Enter` opens the box, a
  native modal `<dialog>` with focus on Close. `←`/`→` step between the
  article's figures, or pan once zoomed (`↑`/`↓` too); `+`/`-` zoom, `0` fits
  it back; `Esc` closes and focus returns to the button that opened it.
- **Archive Checker** (`/journal/archive-checker`): a single-key review loop —
  `←`/`→` previous/next article in the filtered list, `A` approve, `R` open the
  report form, `Ctrl`/`Cmd`+`Enter` submit the report, `Esc` cancel/close, `?`
  the shortcuts help. Single-key shortcuts are suppressed while typing in a
  field. Sidebar rows are real buttons (`Tab`/`Enter` work without the
  shortcuts); all filters and the open article ride the URL.

## Admin (Harbour SPA)

- **Search box → list**: the standard [search-bar keys](#search-bars-the-standard)
  — `↓` into the list, `Esc` clears, instant filter as you type.
- **List rows**: `↑`/`↓` move the highlight, `Enter`/`Space` open the record, the
  row is also click-to-open. The selection checkbox is a separate control
  (clicking it doesn't open the record).
- **Bulk actions**: operate on the current selection; reachable by `Tab`.
- **Inline edit / saved views**: `Enter` confirms, `Esc` cancels.
- **Reorderable lists** (`ReorderableList.tsx`) — the grip is a real `<button>`,
  so `Tab` reaches it:

  | Key | On the grip |
  | --- | --- |
  | `Space` / `Enter` | Pick the row up. Press again to drop it where it is. |
  | `↑` / `↓` | Move the held row one place. Nothing while it is not held. |
  | `Esc` | Abandon the move — the row goes back and nothing is saved. |
  | `Tab` | Also abandons it. A row left in the air on a screen nobody is looking at is worse than a cancelled move. |

  Every move is announced in a live region (*"Journal moved to position 2 of
  7"*), and the grip carries the same instructions as an `aria-describedby` —
  there is nothing on screen, because six dots is a convention and
  [copy-style](copy-style.md) bans a note under a control.

  The ↑/↓ buttons stay beside it. **They are not the no-JS fallback** — the
  admin is a React island, so with scripting off there is no screen to fall
  back to. They are for a pointer that cannot drag and for anyone who would
  rather press a button.

  🛑 **The grip and the arrows are ONE act with two input methods, and
  "Move to…" is a different act.** A `ReorderableList` is one-dimensional by
  construction: it reorders SIBLINGS, inside one parent, and never changes what
  a row sits under. Crossing a level — About's rail into the Journal's — is the
  one thing a drag cannot express and a
  keyboard cannot do at all, so it is a dialog on the row (Website → Pages,
  `WebsiteMenu.tsx`). Three controls, two acts: do not collapse them.

  🛑 **A filtered list cannot be reordered, and the grips go QUIET rather than
  away.** `ReorderableList` hands its caller the whole list it was given, so a
  drag between two visible rows of six would save an order that silently dropped
  four. `disabled` says so; a control that vanishes while somebody types reads
  as a screen that has broken.
- **Search inside a facet group** (People's Spoke at, `search` on
  `FacetGroup`): the search-bar keys at rail size. `↓` from the box goes to the
  first option and `↑` from the first comes back, `↑`/`↓` move between the
  options, `Enter` ticks the first match, `Esc` clears.
- **Filter chips** (the attendee list): real `<button>`s carrying
  `aria-pressed`, so they are in the tab order and `Space` presses one. A chip
  is never a styled `div` — that is the whole reason.
- **Attendance** (the attendee list, upcoming): one checkbox per SEAT, reached
  by `Tab`, `Space` to tick. The write is optimistic, so the tick does not
  bounce back while the re-read is in flight.
- **Event recordings** (the event editor): `Enter` on "Add a recording" opens
  the form and moves focus to the first field, so adding one never needs the
  mouse. The rows are plain inputs and a `<select>` that save on blur/change —
  `Tab` through them and the change is stored; there is no per-row Save to find.

The admin list keyboard model lives in `src/admin/PeopleList.tsx`
(`onSearchKey` + the row `onKeyDown`); reuse it for any new list.

## 🛑 Moving a dialog's trigger breaks its focus return, silently

**A `returnFocusRef` pointing at an unmounted element does not error.** React
leaves the ref `null`, the dialog closes, and focus goes to `<body>` — so a
keyboard user is dropped at the top of the document with no error in the
console, nothing wrong in a screenshot, and every other assertion still passing.

This is a **bug class, not an instance**, and it fires whenever a region that
owns a dialog trigger is moved, renamed or dissolved. The ref survives the
button it named: it still compiles, still type-checks, and still reads as wired
up. All three of the member record's filing dialogs had it at once when design
§136 deleted the drawer holding their buttons (2026-08-27) — `archiveBtnRef`
pointed at nothing at all, and the erase and log-a-request refs pointed at
buttons that only exist on an *archived* record, so opening them from the new
menu on a live one returned focus nowhere.

So, whenever you move a control that opens a dialog:

- **Follow every `returnFocusRef` to the element it names** and check that
  element is still rendered in the same conditions the dialog can be opened in.
- **Where two controls can open one dialog and only one is ever mounted** —
  a menu item on a live record, a band button on an archived one — the ref is
  chosen by which, not fixed at declaration. `MemberDetail.tsx`'s
  `filingReturnRef` is the pattern.
- **Pin it with a spec**, because nothing else will catch it: open the dialog,
  press `Esc`, assert focus is on the trigger. `admin-member-record.spec.ts`
  does this for all three filing dialogs in one loop.

🛑 **AND IT IS NOT ONLY DIALOGS.** Any control that unmounts ITSELF has the same
hole with no ref to follow. The approve screen's "Decline" swaps the two buttons
for a reason box and "Keep the application open" swaps them back, so each press
destroys the button that was pressed: the way in was fixed on 2026-09-05 and the
way out dropped focus to `<body>` until 2026-09-06. When a press replaces the
region it was in, say where focus goes — and remember the effect that does it
also runs on the first render, so it needs a flag saying this was a press.

## Tests

Keyboard behaviour is covered by Playwright e2e and must grow with features:

- `tests/e2e/archive-checker.spec.ts` — `A` approves, `Ctrl+Enter` sends a
  report.
- `tests/unit/dialog-initial-focus.test.tsx` and
  `tests/unit/dialog-focus-return.test.tsx` — a dialog opens on a field or on
  the way out, never on its destructive button, and hands focus back to its
  trigger.
- `tests/e2e/admin-membership-tiers.spec.ts` — the tiers reordered with the
  ↑/↓ arrows from the keyboard, and the Membership page following.
- `tests/unit/reorderable-list.test.tsx` — reordering by the grip and the
  arrows, with `Esc` putting it back.
  🛑 **`hover()` before reading a bounding box in a drag test.** `page.mouse`
  takes VIEWPORT coordinates and `boundingBox()` will return a `y` below the
  fold quite happily, so the press lands on nothing, no pointer event fires at
  all, and the failure reads as "the grip does not drag".
  🛑 **A reorder arrow that becomes `disabled` under the finger drops focus to
  `<body>`**, so walking a row to the top with `Enter` lands you nowhere with
  nothing on screen to say why. It said here that the same trap was waiting in
  every other paired ↑/↓ in the admin, and it was — in four more. The fix now
  lives once, in `ReorderableList`, which owns both arrows on every screen;
  `tests/unit/reorderable-list.test.tsx` pins it.
- `tests/e2e/admin-journal-issue.spec.ts` — an issue's table of contents keyed
  into a new order, `Esc` putting it back unsaved, ending on the public issue
  page.
- `tests/e2e/event-recordings.spec.ts` — adding a recording in the event
  editor from the keyboard alone, and what a signed-out visitor may watch.
- `tests/e2e/review-proposals.spec.ts` — a conference's proposals ticked with
  `Space` and accepted together from the bar, `Esc` handing focus back to the
  bar's button, and focus landing on the list's select-all once the bar has
  gone with the selection.

When you add an interactive surface, add or extend the matching spec in the same
PR. A feature without keyboard coverage isn't finished.

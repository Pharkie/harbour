// The two classnames every admin field uses, in one place so no editor carries
// its own copy: hand-rolled copies drift on background, border, height and type
// size until one form draws two kinds of field.
//
// `.field` (src/styles/global.css) IS the control — it is the design system's
// `.k-input` line for line (docs/design-source/ds/kit.css), and it tracks
// --control-h, so it stays 44px on touch and at phone widths even in compact
// density (§61). A Tailwind utility still overrides it where a screen needs a
// narrower or denser field, because `.field` lives in `@layer components` and
// utilities win.
//
// 🛑 ADDING A FIELD? Import this. Do not write a new class string: a second
// `inputCls`, or the old hand-rolled shape under another name, is how eight
// copies of one field drifted apart on four axes.
export const inputCls = "field";

// The same control at the smaller UI type size, for the screens built out of
// long runs of narrow controls — the campaign editor, the system-email
// catalogue. It is a TYPE size, not a second field: same 44px target, same
// background, same border.
export const inputDenseCls = `${inputCls} text-ui-sm`;

// The same control in a dense row: a table of articles, a ticket type's line, a
// speaker's or a link's row, a select in a sentence of controls. The compact
// step (32px) with a mouse, the 44px target otherwise (§61); the outline, hover,
// focus and invalid states are `.field`'s. The call site sets the type size.
export const inputRowCls = `${inputCls} px-2 pointer-fine:h-8`;

// The gaps between removable chips (./Chip.tsx) that wrap. Unless the pointer
// is a mouse a chip's × has a 44px target on a 26px chip, so it reaches 9px above and below the
// chip and 8px past its end: rows 18px apart and chips 8px apart keep one
// chip's target off the next chip's and off the row of controls under them.
export const chipGapCls = "gap-x-2 gap-y-[18px] pointer-fine:gap-y-2";

// A box of chips with a type-ahead after them: people on an event, an issue's
// editors, an article's authors, a campaign's or a test's recipients. The box
// is the field (surface, outline, hover; its focus ring is `.field:has(input:
// focus)`), so the type-ahead's own input inside it is bare. The chips are
// `Chip` (./Chip.tsx). The box's 8px padding and its edge take the first and
// last rows' 9px reach, so a target stops at the box's own edge.
export const pillBoxCls = `${inputCls} flex h-auto flex-wrap items-center ${chipGapCls} p-2`;

/**
 * THE FIELD LABEL, and it is the design system's, not the admin's own.
 *
 * `docs/design-source/ds/kit.css` defines `.k-field label` as
 * `font-size:13.5px; font-weight:500` in sentence case — no mono, no uppercase,
 * no letter-spacing.
 *
 * 🛑 THE SENTENCE CASE COSTS NOTHING AT THE CALL SITES: every label string in
 * this codebase is written in sentence case ("Practice name", "Trained at",
 * "Publication date"), so leaving out `uppercase` is the whole of it. The one
 * genuinely capitalised string, `label="ISBN"` in ArticleDetail, is an acronym
 * and correctly stays as it is.
 *
 * 🛑 THE COLOUR IS kit.css's TOO: half-adopting a spec leaves a hybrid nobody
 * drew. `--color-foreground` resolves through `--text-primary` to `--ink-950`,
 * which is the exact value kit.css asks for, so the token is `text-foreground`
 * rather than a literal.
 *
 * 🛑 THIS IS A FIELD LABEL, NOT A HEADING. Column headers, report kickers and
 * key/value captions keep the mono/uppercase treatment — they are a different
 * thing.
 */
export const lbl = "text-[13.5px] font-medium text-foreground";

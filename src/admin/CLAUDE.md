# src/admin — the client-side admin island

- 🛑 **`data.ts` is the client bundle and must NOT import `src/services/**`.**
  Shared vocabulary (option lists, label maps, formatters, status derivations)
  lives in client-safe `src/lib/`; the service re-exports it, this bundle
  imports the same. Never hand-copy one — that is how `/membership` prices and
  the "Former member" tag silently drifted. See docs/conventions.md, "Shared
  vocabulary lives in client-safe `lib/`".
- **Lists** render through `ListLayout.tsx` + the shared facet rules in
  `src/lib/facets.ts` (docs/facets.md) — never hand-roll an option list or
  re-implement the "More (N)" cap. Rows carry `data-row` and keyboard moves via
  `useRowKeyboard` (docs/keyboard.md).
- **Tabs** are `HarbourTabs.tsx`, with the tab in the URL (`?tab=`) — tabs are
  one thing seen several ways; saved views are many things sliced.
- **Copy follows docs/copy-style.md, in the admin too**: no standfirsts, no
  helper sentences under controls, a dialog lists FILES not themes. If a
  control needs a sentence to explain it, fix the control.
- 🛑 **Asking before an act is `useConfirm()`, never `window.confirm`.** A
  native box has no focus trap, no Escape handling and no styling, and its
  buttons say OK and Cancel whatever the question was. `await confirm({ … })`, render
  `{confirmDialog}`, and per copy-style the title NAMES the act, the body states
  facts, and each button says what it does. Irreversible acts take
  `typeToConfirm`.
- 🛑 **Asking FOR A VALUE is `usePrompt()`, never `window.prompt`.** Its sibling,
  same shape: `await prompt({ … })` resolves to the trimmed string or to `null`
  for every way out, and `{promptDialog}` renders the house Dialog with a
  labelled field. **Pass `validate`** — it runs while the dialog is still open,
  so the refusal lands beside the field with what was typed still in it, not
  after a closed prompt with all of it to retype.
- Section settings live behind that section's own cog, never central Settings
  (docs/harbour-ia.md).

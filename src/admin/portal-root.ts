/**
 * WHERE A PORTALLED POPOVER GOES.
 *
 * 🛑 NOT `document.body`, WHICH IS OUTSIDE THE THEME. Dark mode in the admin is
 * a `.dark` class on the shell's own root (Shell.tsx: it is scoped there so the
 * public site is never dark), and the tokens are CSS variables redefined under
 * that class. A menu portalled to `<body>` is a SIBLING of the shell, so every
 * variable resolves to its light value and the menu comes out light inside a
 * dark admin.
 *
 * The shell is still outside every clipping context a popover has to escape —
 * `.dialog-body { overflow-y: auto }`, the folder rail, a scrollable table —
 * which is the whole reason these portal at all (see TypeAhead). It has no
 * `overflow`, no `transform` and no `z-index`, so `position: fixed` coordinates
 * and z-index still mean what they meant under `<body>`.
 *
 * Falls back to `<body>` so a caller rendered outside the admin still works.
 */
export const adminPortalRoot = (): HTMLElement => document.querySelector<HTMLElement>(".admin-shell") ?? document.body;

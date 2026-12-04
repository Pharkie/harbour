// WHICH ELEMENT CARRIES THE DARK CLASS, for the code that cannot ask CSS.
//
// Almost everything in Harbour gets its theme from tokens and never asks. The
// exceptions are the maps: MapLibre picks a STYLE URL at construction, so it has
// to be told, and it has to be told again when the reader changes theme.
//
// 🛑 IT IS NOT `document.documentElement`, AND GETTING THAT WRONG IS SILENT. The
// admin shell computes `override ?? systemDark` and puts `dark` on its own
// wrapper (Shell.tsx) — the `<html>` element carries nothing, and on the default
// "System" setting nothing anywhere carries a class at all, because the token
// sheet does it with `prefers-color-scheme`. A map that checks the wrong element
// finds `false`, draws its light style on a dark record and reports nothing.
//
// So this reads the shell's class where there is one and falls back to the media
// query, which is the same answer the stylesheet is acting on.

/** The element the admin shell puts `dark` on, if this page has one. */
export function themeRootEl(): HTMLElement | null {
  return document.getElementById("admin-main")?.parentElement ?? null;
}

/** Is the interface dark right now? */
export function isDarkNow(root: HTMLElement | null = themeRootEl()): boolean {
  if (root) return root.classList.contains("dark");
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * Call `onChange` whenever the theme flips, and return the unsubscribe.
 *
 * Both sources, because either can move: the shell's class when the reader picks
 * Light or Dark, and the media query when they are on System and the operating
 * system changes underneath them.
 */
export function onThemeChange(onChange: (dark: boolean) => void): () => void {
  const root = themeRootEl();
  let last = isDarkNow(root);
  const fire = () => {
    const now = isDarkNow(root);
    if (now !== last) {
      last = now;
      onChange(now);
    }
  };
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener("change", fire);
  const observer = root ? new MutationObserver(fire) : null;
  observer?.observe(root!, { attributes: true, attributeFilter: ["class"] });
  return () => {
    mq.removeEventListener("change", fire);
    observer?.disconnect();
  };
}

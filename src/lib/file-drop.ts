/**
 * Drag and drop for a file upload box. A file dropped on a `[data-file-drop]`
 * element goes into the file input inside it, exactly as if it had been chosen
 * with that input's button: the input shows its name and the box's own button
 * still sends it, so a drop never uploads by itself (where choosing a file
 * already sends it, so does a drop). The box carries `data-dragover` while a
 * file is held over it, for the drag-over style in global.css.
 *
 * A box inside another box takes its own drops: the input a box fills is the
 * one not inside a nested box, and the outer box lets go while a file is over
 * the inner one. A disabled input (its box busy uploading) takes no drop.
 *
 * A file let go just outside a box would make the browser open it in place of
 * the page, and the form with it, so a drop of files anywhere else on the page
 * is refused.
 *
 * Browser only; safe to import into a page script or a React island.
 * Idempotent: a box is wired once however often it is passed in.
 *
 * - An Astro page calls `enableFileDrops()` from its script.
 * - A React component puts `ref={fileDropRef}` on the box, so a box rendered
 *   later (or again) is wired when it mounts.
 */
const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");

const boxOf = (target: EventTarget | null): Element | null => (target instanceof Element ? target.closest("[data-file-drop]") : null);

// Each wired box is numbered in `data-file-drop-ready`, and "is this box's own"
// compares numbers, not elements: happy-dom hands back a different object for
// a <form> than the one listened on.
let boxes = 0;
const idOf = (el: Element | null): string | null => el?.getAttribute("data-file-drop-ready") ?? null;

/** The input this box fills: its own, not one inside a nested box. */
function inputOf(box: HTMLElement): HTMLInputElement | null {
  for (const input of box.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
    if (idOf(input.closest("[data-file-drop]")) === idOf(box)) return input.disabled ? null : input;
  }
  return null;
}

let pageGuarded = false;

function guardPage(): void {
  if (pageGuarded || typeof window === "undefined") return;
  pageGuarded = true;
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e) || boxOf(e.target)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "none";
  });
  window.addEventListener("drop", (e) => {
    if (hasFiles(e) && !boxOf(e.target)) e.preventDefault();
  });
}

/** Wire one box. */
export function enableFileDrop(box: HTMLElement): void {
  guardPage();
  if (box.hasAttribute("data-file-drop-ready")) return;
  boxes += 1;
  box.setAttribute("data-file-drop-ready", String(boxes));
  // dragenter and dragleave fire for every element the pointer crosses, so the
  // box counts the ones that are its own rather than flickering.
  let depth = 0;
  const own = (e: Event) => idOf(boxOf(e.target)) === idOf(box);
  const clear = () => {
    depth = 0;
    box.removeAttribute("data-dragover");
  };
  box.addEventListener("dragenter", (e) => {
    if (!hasFiles(e) || !own(e)) return;
    e.preventDefault();
    depth += 1;
    if (inputOf(box)) box.setAttribute("data-dragover", "");
  });
  box.addEventListener("dragover", (e) => {
    if (!hasFiles(e) || !own(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = inputOf(box) ? "copy" : "none";
  });
  box.addEventListener("dragleave", (e) => {
    if (!own(e)) return;
    depth -= 1;
    if (depth <= 0) clear();
  });
  box.addEventListener("drop", (e) => {
    if (!hasFiles(e) || !own(e)) return;
    e.preventDefault();
    clear();
    const input = inputOf(box);
    const dropped = Array.from(e.dataTransfer!.files);
    if (!input || dropped.length === 0) return;
    const chosen = new DataTransfer();
    for (const file of input.multiple ? dropped : dropped.slice(0, 1)) chosen.items.add(file);
    input.files = chosen.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    // A hidden input behind a visible button is left alone: focus on it would
    // land where nobody can see it.
    if (input.getAttribute("aria-hidden") !== "true") input.focus();
  });
}

/** Wire every box under `root` (a page script's call). */
export function enableFileDrops(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-file-drop]").forEach(enableFileDrop);
  guardPage();
}

/** `ref={fileDropRef}` on a React component's box. Stable, so React calls it
 *  only when the box mounts. */
export function fileDropRef(box: HTMLElement | null): void {
  if (box) enableFileDrop(box);
}

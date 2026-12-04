// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { RichText } from "../../src/admin/RichText";
import { RichTextBasic } from "../../src/admin/RichTextBasic";

// A toolbar button lit means "the caret is inside this formatting". Until the
// editor has had focus there is no caret, but there is a selection, and the
// editor puts it wherever the opening content left it. A stored body that does
// not round-trip (the Submission's import left paragraphs outside any <p>) is
// re-seeded on mount, and `setContent` maps the selection through a whole-
// document replace to the END: a page ending in a numbered list opened with
// Numbers on. So nothing is lit until the first focus.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  // Unmounting destroys the TipTap editor, whose document listeners would
  // otherwise outlive the environment (see insert-never-replaces.test.ts).
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

// As the Submission is stored: a dated paragraph, a bare run, and a numbered
// list to finish.
const BODY = "<p>27 March 2026</p>\nA paragraph the import left bare.<ol><li>First</li><li>Second</li></ol>";

async function open(editor: "page" | "basic"): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      editor === "page" ? <RichText html={BODY} onChange={() => {}} /> : <RichTextBasic html={BODY} onChange={() => {}} label="Description" />,
    );
  });
  // TipTap mounts its view a tick after the first render.
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return host;
}

const numbers = (el: HTMLElement): HTMLButtonElement =>
  [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Numbers")!;

const pressed = (el: HTMLElement): string[] =>
  [...el.querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent?.trim() ?? "");

describe.each(["page", "basic"] as const)("the %s editor's toolbar", (kind) => {
  it("lights nothing before the editor has had focus", async () => {
    const el = await open(kind);
    expect(numbers(el)).toBeTruthy();
    expect(pressed(el)).toEqual([]);
  });

  it("lights Numbers once the caret is in the list", async () => {
    const el = await open(kind);
    const surface = el.querySelector<HTMLElement>(".ProseMirror")!;
    const item = surface.querySelector("ol li p")!;
    await act(async () => {
      surface.focus();
      surface.dispatchEvent(new FocusEvent("focus"));
      const range = document.createRange();
      range.setStart(item.firstChild!, 1);
      range.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(numbers(el).getAttribute("aria-pressed")).toBe("true");
  });
});

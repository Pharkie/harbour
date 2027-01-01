// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ArticleReferences } from "../../src/admin/ArticleReferences";
import type { AdminReference } from "../../src/admin/data";

// Closing a reference's form, by either route, puts focus back on its Change
// button and says what the row now reads in a status line that was already there.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

const reference = (id: string, kind: string) => ({ id, kind, html: `Reference ${id}.` }) as AdminReference;

function Harness() {
  const [refs, setRefs] = useState([reference("a", "chapter"), reference("b", "book")]);
  return <ArticleReferences articleId="x" references={refs} onSaved={(saved) => setRefs((all) => all.map((r) => (r.id === saved.id ? saved : r)))} />;
}

const click = (el: Element) => act(async () => (el as HTMLElement).click());
const byText = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
const change = (n: number) => document.querySelector<HTMLButtonElement>(`[aria-label="Change the kind of reference ${n}"]`)!;
const status = () => document.querySelector('[role="status"]')!;

describe("the article screen's reference kinds", () => {
  it("returns focus to the row's Change button after Save kind or Cancel, and announces it", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ reference: reference("b", "thesis"), doiStatus: null, oldOnJournalSite: false }));
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const line = status();
    expect(line.textContent).toBe("");

    await click(change(1));
    await click(byText("Cancel"));
    expect(document.activeElement).toBe(change(1));
    expect(line.textContent).toBe("Chapter");

    await click(change(2));
    await click(byText("Save kind"));
    expect(document.activeElement).toBe(change(2));
    expect(status()).toBe(line);
    expect(line.textContent).toBe("Thesis");
  });
});

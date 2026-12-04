// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PersonHit } from "../../src/lib/people-lookup";

// 🛑 ENTER PICKS THE PERSON WHO IS HIGHLIGHTED, NOT WHOEVER NOW SITS IN THAT
// ROW. The person picker shows the last answer, filtered, while the server's
// answer for what was just typed is on its way (PersonPicker's "head start"),
// then swaps the new answer in. A highlight held as an index lets an answer
// landing between ↓ and Enter move a different person under it, and Enter
// would make them committee holder, organiser or campaign recipient.
//
// The lookup answers in name order, so typing FORWARD keeps the old answer as
// the top of the new one and nothing moves. Taking a letter off, or typing over
// the text, brings in names that sort earlier, and those push everyone down.

const person = (name: string): PersonHit => ({
  id: `id-${name.toLowerCase().replace(/\s+/g, "-")}`,
  name,
  email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.org`,
  member: true,
});

let register: PersonHit[] = [];
/** Terms whose answer waits until `release` lets it go. */
const holding = new Set<string>();
const held = new Map<string, () => void>();

/** What /api/people/lookup answers: name or email contains the term, in name
 *  order, the first eight (services/people-lookup.ts lookupPeople). */
function answerFor(q: string): { people: PersonHit[]; total: number } {
  const hits = register
    .filter((p) => p.name.toLowerCase().includes(q) || p.email.includes(q))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.email.localeCompare(b.email));
  return { people: hits.slice(0, 8), total: hits.length };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  holding.clear();
  held.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const q = new URL(url, "http://harbour.test").searchParams.get("q") ?? "";
          const signal = init?.signal;
          const aborted = () => reject(new DOMException("Aborted", "AbortError"));
          signal?.addEventListener("abort", aborted);
          const answer = () => {
            if (signal?.aborted) return aborted();
            resolve(new Response(JSON.stringify(answerFor(q)), { status: 200, headers: { "content-type": "application/json" } }));
          };
          if (holding.has(q)) held.set(q, answer);
          else answer();
        }),
    ),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const { PersonPicker } = await import("../../src/admin/PersonPicker");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Past the picker's 150 ms pause, and the answer's round trip. */
const settle = () => act(async () => { await sleep(200); });

let input: HTMLInputElement;

async function render(onPick: (p: PersonHit) => void): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<PersonPicker onPick={onPick} ariaLabel="Committee holder" placeholder="Search people" clearOnPick />);
  });
  input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  await act(async () => { input.focus(); });
}

async function type(value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(key: string): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function release(term: string): Promise<void> {
  holding.delete(term);
  await act(async () => { held.get(term)?.(); });
  await settle();
}

const label = (el: Element) => el.querySelector(".text-ui-sm")?.textContent ?? "";
const rows = () => [...document.querySelectorAll('[role="option"]')].map(label);
const highlighted = () => [...document.querySelectorAll('[role="option"][aria-selected="true"]')].map(label);

describe("the person picker's highlight", () => {
  it("stays on the person highlighted when an answer lands between ↓ and Enter", async () => {
    register = ["Anne Smart", "Anne Smith", "John Smith"].map(person);
    const picked = vi.fn();
    await render(picked);

    await type("smi");
    await settle();
    expect(rows()).toEqual(["Anne Smith", "John Smith"]);

    // One letter off: the "smi" answer, filtered, is shown while "sm" is asked.
    holding.add("sm");
    await type("sm");
    await settle();
    expect(rows()).toEqual(["Anne Smith", "John Smith"]);
    await press("ArrowDown");
    expect(highlighted()).toEqual(["John Smith"]);

    // The answer brings Anne Smart in above everyone.
    await release("sm");
    expect(rows()).toEqual(["Anne Smart", "Anne Smith", "John Smith"]);
    expect(highlighted()).toEqual(["John Smith"]);

    await press("Enter");
    expect(picked).toHaveBeenCalledTimes(1);
    expect(picked.mock.calls[0]![0].name).toBe("John Smith");
  });

  it("lets the highlight go when that person drops out of the answer, so Enter picks nobody", async () => {
    // Eight Smiths fill the "smi" answer; "sm" adds an Aaron Smart, who sorts
    // first and pushes the eighth Smith off the end of it.
    register = ["Aaron Smart", ...["Anne", "Bea", "Cat", "Dan", "Eve", "Finn", "Gus", "Hal"].map((n) => `${n} Smith`)].map(person);
    const picked = vi.fn();
    await render(picked);

    await type("smi");
    await settle();
    holding.add("sm");
    await type("sm");
    await settle();
    for (let i = 0; i < 7; i++) await press("ArrowDown");
    expect(highlighted()).toEqual(["Hal Smith"]);

    await release("sm");
    expect(rows()).not.toContain("Hal Smith");
    expect(highlighted()).toEqual([]);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();

    await press("Enter");
    expect(picked).not.toHaveBeenCalled();

    // ↓ starts again from the top.
    await press("ArrowDown");
    expect(highlighted()).toEqual(["Aaron Smart"]);
  });
});

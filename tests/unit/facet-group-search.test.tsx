// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { FacetGroup } from "../../src/admin/ListLayout";

// The search inside an admin facet group (People's Spoke at): drawn only where
// the group overflows its cap, it narrows the options to the words typed, and a
// ticked option stays on the rail whatever is typed.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const item = (label: string, checked = false) => ({ id: label, label, checked, count: 1, onToggle: () => {} });

function draw(items: ReturnType<typeof item>[]): void {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<FacetGroup title="Spoke at" search="Find an event" items={items} />));
}

const box = () => host!.querySelector<HTMLInputElement>('input[type="search"]');
const labels = () => [...host!.querySelectorAll("label > span.flex-1")].map((l) => l.textContent);

function type(text: string): void {
  const input = box()!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const EVENTS = ["Spring lecture (2025)", "Annual Conference 2025", "Autumn seminar (2025)", "Annual Conference 2024", "Winter webinar (2024)", "Summer school (2023)"];

describe("FacetGroup search", () => {
  it("is not drawn on a group that shows every option", () => {
    draw(EVENTS.slice(0, 5).map((e) => item(e)));
    expect(box()).toBeNull();
  });

  it("is drawn where the group overflows, and narrows to every word typed", () => {
    draw(EVENTS.map((e) => item(e)));
    expect(box()?.getAttribute("aria-label")).toBe("Find an event");
    type("conference annual");
    expect(labels()).toEqual(["Annual Conference 2025", "Annual Conference 2024"]);
  });

  it("keeps a ticked option whatever is typed, and says when nothing matches", () => {
    draw([...EVENTS.map((e) => item(e)), item("Deleted event", true)]);
    type("no such event");
    expect(labels()).toEqual(["Deleted event"]);
    expect(host!.textContent).toContain("No matches");
  });
});

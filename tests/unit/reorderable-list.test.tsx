// @vitest-environment happy-dom
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { ReorderableList, dropBoundary, landingIndex, reorder } from "../../src/admin/ReorderableList";

// THE ONE REORDERABLE LIST, held to the three ways it promises to move a row.
//
// The maths is tested as maths — `reorder`, `dropBoundary` and `landingIndex`
// are pure and every screen's order goes through them. The KEYBOARD is tested by
// rendering, for the reason dialog-focus-return.test.tsx gives about Dialog: the
// defect this component exists to prevent is in what the component does, not in
// what its callers author, and the point of it is that authoring does not
// decide it.
//
// 🛑 THE CANCEL CASE IS THE ONE THAT MATTERS. Escape has to put the row back AND
// tell nobody — a component that committed the provisional order on the way out
// would pass every "moves a row" assertion and quietly save a move the person
// had just abandoned.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(ui: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(ui);
  });
}

type Row = { id: string; name: string };
const ROWS: Row[] = [
  { id: "a", name: "About" },
  { id: "b", name: "Find a therapist" },
  { id: "c", name: "Events" },
  { id: "d", name: "Journal" },
];

/** The saves the harness was asked to make, newest last. */
const saves: string[][] = [];

function Harness({ initial = ROWS }: { initial?: typeof ROWS }) {
  const [rows, setRows] = useState(initial);
  return (
    <div data-list>
      <ReorderableList
        items={rows}
        keyOf={(r) => r.id}
        nameOf={(r) => r.name}
        onReorder={(next) => {
          saves.push(next.map((r) => r.id));
          setRows(next);
        }}
        rowAs="div"
      >
        {(r, ctl) => (
          <>
            {ctl.grip}
            <span data-name>{r.name}</span>
            {ctl.arrows}
          </>
        )}
      </ReorderableList>
    </div>
  );
}

/** Saves that have been STARTED and not yet answered, oldest first. */
const pending: (() => void)[] = [];

/**
 * A list whose save you answer by hand, so "while the server is thinking" is a
 * state a test can stand in.
 *
 * 🛑 `greyWhileSaving` IS A CASE, NOT SCAFFOLDING. `MembershipTiersPage`,
 * `EventCategoriesSection` and `InstitutionsSection` each passed a
 * `disabled={busy}` of their own, so the grip under the finger went `disabled`
 * for the length of the round trip and the browser dropped focus to `<body>`.
 * They pass nothing now — but the component has to survive a caller that does,
 * because the next screen to adopt it will reach for the same flag.
 */
function SlowHarness({ greyWhileSaving = false }: { greyWhileSaving?: boolean }) {
  const [rows, setRows] = useState(ROWS);
  const [busy, setBusy] = useState(false);
  return (
    <div data-list>
      <ReorderableList
        items={rows}
        keyOf={(r) => r.id}
        nameOf={(r) => r.name}
        disabled={greyWhileSaving && busy}
        onReorder={(next) => {
          saves.push(next.map((r) => r.id));
          setBusy(true);
          return new Promise<void>((resolve) => {
            pending.push(() => {
              setRows(next);
              setBusy(false);
              resolve();
            });
          });
        }}
        rowAs="div"
      >
        {(r, ctl) => (
          <>
            {ctl.grip}
            <span data-name>{r.name}</span>
            {ctl.arrows}
          </>
        )}
      </ReorderableList>
    </div>
  );
}

/** Answer the oldest outstanding save, and let React settle. */
const answerSave = async (): Promise<void> => {
  await act(async () => {
    pending.shift()!();
  });
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  });
};

const onScreen = (): string[] => [...document.querySelectorAll("[data-name]")].map((n) => n.textContent!);
const grip = (name: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`button[aria-label="Reorder ${name}"]`)!;
const arrow = (name: string, dir: "up" | "down"): HTMLButtonElement =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="Move ${name} ${dir}"]`)!;
const said = (): string => document.querySelector('[role="status"]')!.textContent!;

const press = async (el: HTMLElement, key: string): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
};

describe("reorder", () => {
  it("moves one item and leaves the rest in order", () => {
    expect(reorder(["a", "b", "c", "d"], 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(reorder(["a", "b", "c", "d"], 0, 3)).toEqual(["b", "c", "d", "a"]);
  });

  it("is a no-op off the ends and on itself", () => {
    expect(reorder(["a", "b"], 0, 0)).toEqual(["a", "b"]);
    expect(reorder(["a", "b"], 0, 2)).toEqual(["a", "b"]);
    expect(reorder(["a", "b"], -1, 1)).toEqual(["a", "b"]);
  });
});

describe("dropBoundary", () => {
  // Row centres 20px apart, so the gaps are at 10, 30, 50 and 70.
  const mids = [20, 40, 60];

  it("counts the gap the pointer is over", () => {
    expect(dropBoundary(mids, 5)).toBe(0);
    expect(dropBoundary(mids, 25)).toBe(1);
    expect(dropBoundary(mids, 45)).toBe(2);
    expect(dropBoundary(mids, 999)).toBe(3);
  });

  it("lands the row where the gap is, closing the hole it left", () => {
    // Dragged from the top, dropped in the last gap: three rows above it move
    // up one, so it lands at 2 rather than at 3.
    expect(landingIndex(0, 3)).toBe(2);
    // Dragged from the bottom upwards: nothing below it has moved.
    expect(landingIndex(2, 0)).toBe(0);
    // Either gap touching the row it came from is no move at all.
    expect(landingIndex(1, 1)).toBe(1);
    expect(landingIndex(1, 2)).toBe(1);
  });
});

describe("the keyboard on the grip", () => {
  afterEach(() => {
    saves.length = 0;
  });

  it("picks a row up, moves it, drops it, and saves the whole order once", async () => {
    await render(<Harness />);
    const g = grip("Journal");
    g.focus();

    await press(g, " ");
    expect(said()).toContain("Journal picked up. Position 4 of 4.");

    await press(g, "ArrowUp");
    await press(g, "ArrowUp");
    expect(onScreen()).toEqual(["About", "Journal", "Find a therapist", "Events"]);
    // Nothing saved yet: the row is still in the air.
    expect(saves).toEqual([]);

    await press(g, "Enter");
    expect(saves).toEqual([["a", "d", "b", "c"]]);
    expect(said()).toContain("Journal dropped at position 2 of 4.");
    expect(onScreen()).toEqual(["About", "Journal", "Find a therapist", "Events"]);
  });

  it("Escape puts the row back and saves nothing", async () => {
    await render(<Harness />);
    const g = grip("About");
    g.focus();

    await press(g, " ");
    await press(g, "ArrowDown");
    await press(g, "ArrowDown");
    expect(onScreen()).toEqual(["Find a therapist", "Events", "About", "Journal"]);

    await press(g, "Escape");
    expect(onScreen()).toEqual(["About", "Find a therapist", "Events", "Journal"]);
    expect(saves).toEqual([]);
    expect(said()).toContain("Move cancelled. About is back at position 1 of 4.");
  });

  it("does not walk a row off either end", async () => {
    await render(<Harness />);
    const g = grip("About");
    g.focus();
    await press(g, " ");
    await press(g, "ArrowUp");
    expect(onScreen()[0]).toBe("About");
    await press(g, "Escape");
  });

  it("ignores the arrow keys until the row is picked up", async () => {
    await render(<Harness />);
    const g = grip("Events");
    g.focus();
    await press(g, "ArrowUp");
    expect(onScreen()).toEqual(["About", "Find a therapist", "Events", "Journal"]);
    expect(saves).toEqual([]);
  });
});

describe("the ↑/↓ fallback", () => {
  afterEach(() => {
    saves.length = 0;
  });

  it("is not drawn for a list of one, where both arrows could only be disabled", async () => {
    await render(<Harness initial={[ROWS[0]!]} />);
    expect(document.querySelector('[aria-label^="Move About"]')).toBeNull();
    // …and the grip stays, so the row keeps its shape.
    expect(grip("About")).toBeTruthy();
  });

  it("saves the whole order on one press", async () => {
    await render(<Harness />);
    await act(async () => {
      arrow("Events", "up").click();
    });
    expect(saves).toEqual([["a", "c", "b", "d"]]);
    expect(onScreen()).toEqual(["About", "Events", "Find a therapist", "Journal"]);
  });

  // 🛑 THE TRAP docs/keyboard.md WARNS ABOUT, guarded in one place rather than
  // hand-written in every screen with a pair of arrows: the button under the
  // finger becomes `disabled` at the end of the list and the browser drops
  // focus to <body>, so walking a row to the top lands you nowhere with nothing
  // on screen to say why.
  it("hands focus BACK to the arrow after the save answers", async () => {
    // Same trap one round trip later: the hand-off below happens on the next
    // frame, the save answers several frames after that, and the re-render is
    // where focus is lost a second time.
    await render(<SlowHarness greyWhileSaving />);
    await act(async () => {
      arrow("Events", "up").click();
    });
    await answerSave();
    expect(document.activeElement).toBe(arrow("Events", "up"));
  });

  it("hands focus to the arrow that still works when a row reaches an end", async () => {
    await render(<Harness />);
    await act(async () => {
      arrow("Find a therapist", "up").click();
    });
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    expect(arrow("Find a therapist", "up").disabled).toBe(true);
    expect(document.activeElement).toBe(arrow("Find a therapist", "down"));
  });
});

/**
 * 🛑 WHAT HAPPENS WHILE THE SERVER IS THINKING. Every assertion above answers
 * its save before the next line runs, so none of them stands in the state a
 * person is actually in a second after they press anything.
 *
 * Two defects live in that second: focus landing on `<body>` after every save,
 * and the second of two quick moves being thrown away.
 */
describe("while a save is in flight", () => {
  afterEach(() => {
    saves.length = 0;
    pending.length = 0;
  });

  it("puts the keyboard back on the grip the row was dropped with", async () => {
    // The greying caller: greying the list while it saves is what can drop focus.
    await render(<SlowHarness greyWhileSaving />);
    const g = grip("Journal");
    g.focus();

    await press(g, " ");
    await press(g, "ArrowUp");
    await press(g, "Enter");
    expect(saves).toEqual([["a", "b", "d", "c"]]);

    // The row has moved and the save has not answered. Focus that falls to
    // <body> here stays there.
    expect(onScreen(), "the order snapped back before the save answered").toEqual([
      "About",
      "Find a therapist",
      "Journal",
      "Events",
    ]);

    await answerSave();
    expect(document.activeElement).toBe(grip("Journal"));
  });

  it("takes a second move rather than dropping it, and does not snap back between them", async () => {
    await render(<SlowHarness />);
    await act(async () => {
      arrow("Journal", "up").click();
    });
    await act(async () => {
      arrow("Journal", "up").click();
    });
    expect(onScreen()).toEqual(["About", "Journal", "Find a therapist", "Events"]);

    // Queued, not sent alongside: each save carries the WHOLE order, so two in
    // flight means the slower answer overwrites the newer one.
    expect(saves, "the second move was sent before the first answered").toEqual([["a", "b", "d", "c"]]);
    await answerSave();
    expect(saves, "the second move was thrown away").toEqual([
      ["a", "b", "d", "c"],
      ["a", "d", "b", "c"],
    ]);
    await answerSave();
    expect(onScreen()).toEqual(["About", "Journal", "Find a therapist", "Events"]);
  });
});

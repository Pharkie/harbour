// @vitest-environment happy-dom
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { Dialog } from "../../src/admin/Dialog";

// 🛑 CLOSING A DIALOG MUST PUT FOCUS BACK ON THE CONTROL THAT OPENED IT — BY
// EVERY ROUTE, NOT THE TWO THE COMPONENT HAPPENS TO OWN.
//
// Esc and a backdrop click are not how anyone closes a dialog: every caller
// renders its own Cancel or Close in `actions`, wired to `onClose` or to its
// own `setOpen(false)`. A `returnFocusRef` honoured only for the dismissals
// the component owns would drop a keyboard user closing Erase or Archive the
// ordinary way at the top of the document.
//
// This test RENDERS rather than reading source: the defect would be in what
// the component does, and the point is that authoring does not decide it.
// Each case asserts focus went INTO the dialog first, so a Dialog that
// silently stopped opening cannot pass by never moving focus at all.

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

const button = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;

const surface = (): HTMLElement | null => document.querySelector('[role="dialog"]');
const backdrop = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>(".dialog-scrim > button")!;

/**
 * A caller shaped like the real ones: an opener button, and a dialog whose way
 * out is authored by the caller — which is the whole point.
 *
 * `unmountOnClose` is the other real shape (MemberDetail wraps its dialogs in
 * `{full && …}`): closing removes the Dialog from the tree rather than passing
 * it `open={false}`.
 */
function Harness({
  passReturnRef = true,
  unmountOnClose = false,
}: {
  passReturnRef?: boolean;
  unmountOnClose?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const dialog = (
    <Dialog
      open={open}
      onClose={close}
      title="Erase this record?"
      returnFocusRef={passReturnRef ? openerRef : undefined}
      actions={
        <>
          <button type="button" className="btn btn-destructive-solid" onClick={close}>
            Erase this record
          </button>
          <button type="button" className="btn btn-ghost" onClick={close}>
            Cancel
          </button>
        </>
      }
    >
      {null}
    </Dialog>
  );
  return (
    <>
      <button type="button" ref={openerRef} onClick={() => setOpen(true)}>
        Filing…
      </button>
      {unmountOnClose ? open && dialog : dialog}
    </>
  );
}

/**
 * The member record's three inline dialogs (unlisting, message, archive) are spelt
 * differently: `onClose` and the Cancel are two separate arrows that happen to
 * flip the same piece of state, and neither is the `onClose` identity Dialog
 * was handed. Dialog cannot tell them apart — both just take `open` false — but
 * "cannot tell them apart" is a claim, and this is the case that makes it one
 * the file states rather than one a reader has to work out.
 */
function InlineHarness() {
  const [archiveOpen, setArchiveOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={openerRef} onClick={() => setArchiveOpen(true)}>
        Filing…
      </button>
      <Dialog
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        title="Archive this record?"
        returnFocusRef={openerRef}
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setArchiveOpen(false)}>
              Archive
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setArchiveOpen(false)}>
              Cancel
            </button>
          </>
        }
      >
        {null}
      </Dialog>
    </>
  );
}

/** Open it the way a keyboard user does: focus the trigger, then activate it.
 *
 *  🛑 NOTHING IS AWAITED BETWEEN THE CLICK AND THE FOCUS ASSERTION, and that is
 *  the test rather than an economy. Initial focus on a `setTimeout(0)` would
 *  leave the dialog on screen for a gap with focus still on the OPENER, outside
 *  the modal, and then take focus back from wherever the operator had moved it
 *  meanwhile: a spec focusing "Delete the draft" would have the timer land on
 *  "Keep it", and Enter would cancel the deletion. Focus lands in the same
 *  commit that mounts the surface, so a case that needs to wait for it is a
 *  regression. */
async function openFromKeyboard(ui: ReactElement = <Harness />): Promise<HTMLButtonElement> {
  await render(ui);
  const opener = button("Filing…");
  opener.focus();
  await act(async () => {
    opener.click();
  });
  expect(surface(), "the dialog did not open — the rest of this case proves nothing").not.toBeNull();
  expect(surface()!.contains(document.activeElement), "focus never entered the dialog").toBe(true);
  return opener;
}

describe("closing a dialog hands focus back to whatever opened it", () => {
  it("🛑 by the Cancel the CALLER renders — the route every dialog in the admin uses", async () => {
    const opener = await openFromKeyboard();
    await act(async () => {
      button("Cancel").click();
    });
    expect(surface()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("by a Cancel wired to the caller's own state setter, not to onClose", async () => {
    const opener = await openFromKeyboard(<InlineHarness />);
    await act(async () => {
      button("Cancel").click();
    });
    expect(surface()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("by the confirming action, which also closes", async () => {
    const opener = await openFromKeyboard();
    await act(async () => {
      button("Erase this record").click();
    });
    expect(document.activeElement).toBe(opener);
  });

  it("by the parent unmounting the dialog rather than passing open={false}", async () => {
    const opener = await openFromKeyboard(<Harness unmountOnClose />);
    await act(async () => {
      button("Cancel").click();
    });
    expect(surface()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("by Escape", async () => {
    const opener = await openFromKeyboard();
    await act(async () => {
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(surface()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("by a backdrop click", async () => {
    const opener = await openFromKeyboard();
    await act(async () => {
      backdrop().click();
    });
    expect(surface()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("with no returnFocusRef, falling back to whatever was focused", async () => {
    // Most of the website dialogs pass no ref. A keyboard user has necessarily
    // focused the trigger to activate it, so activeElement is the right answer
    // for them — the ref exists for the browsers where a MOUSE click leaves
    // activeElement on <body>.
    const opener = await openFromKeyboard(<Harness passReturnRef={false} />);
    await act(async () => {
      button("Cancel").click();
    });
    expect(document.activeElement).toBe(opener);
  });

  it("prefers returnFocusRef when nothing was focused at open time", async () => {
    await render(<Harness />);
    const opener = button("Filing…");
    // No opener.focus() — Safari does not focus a <button> on click, so
    // activeElement is <body> and the ref is the only thing left to go on.
    await act(async () => {
      opener.click();
    });
    expect(surface()).not.toBeNull();
    await act(async () => {
      button("Cancel").click();
    });
    expect(document.activeElement).toBe(opener);
  });
});

describe("a dialog takes focus on the way in, and does not take it back", () => {
  // 🛑 Initial focus in a passive effect on a `setTimeout(0)` leaves the
  // dialog painted, announced and operable for a gap in which focus is still on
  // the OPENER, outside the modal, and whatever the operator does in that gap
  // is then undone by the timer. In e2e that reads as a 15s navigation timeout,
  // which is the one thing the cause does not look like.
  it("🛑 focus is inside it before anything can observe it — there is no tick to wait for", async () => {
    await render(<Harness />);
    button("Filing…").focus();
    await act(async () => {
      button("Filing…").click();
    });
    // No settle, no timer, no rAF. The commit that mounts the surface is the
    // commit that moves focus.
    expect(surface()!.contains(document.activeElement), "focus was still outside the modal once it was on screen").toBe(true);
  });

  it("🛑 and it stays where the operator puts it — a later tick must not steal it back", async () => {
    await openFromKeyboard();
    const confirming = button("Erase this record");
    confirming.focus();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.activeElement, "something moved focus after the operator had chosen a control").toBe(confirming);
  });
});

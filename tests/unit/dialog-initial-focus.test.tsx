// @vitest-environment happy-dom
import { useRef, useState, act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { Dialog } from "../../src/admin/Dialog";

// 🛑 A DIALOG MAY NOT OPEN WITH ITS OWN DESTRUCTIVE BUTTON FOCUSED.
//
// A confirm dialog's body is a list of sentences and its `actions` are
// authored CONFIRMING-ACTION-FIRST, so a fallback of "the first focusable
// element in the surface" focuses the destructive button. On Website →
// Navigation, Enter on "Remove from menu" and Enter again would take About off
// the public site's header.
//
// The rule lives in the component rather than in a convention, because the
// admin has dozens of bespoke dialogs and the next one will not read a
// convention either.
//
// So the assertions below are about the COMPONENT, not about any caller. Each
// case is a real shape from the admin, spelt the way its file spells it.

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
  // 🛑 NOTHING TO WAIT FOR, AND THAT IS AN ASSERTION. Initial focus is a LAYOUT
  // effect (see Dialog's note), so it has landed by the time the render
  // returns. A timer here would make these cases pass over a component that
  // takes focus a tick late.
}

/** What has focus, described the way the assertions read: a button by its
 *  label, a field by its accessible name. */
function focused(): string {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return "<body>";
  const label = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
  return `${el.tagName.toLowerCase()}:${label}`;
}

/**
 * The shape every confirm in the admin has: a destructive button, then the way
 * out, with whatever body the caller passes.
 */
function Confirm({
  body,
  initialFocus,
}: {
  body: ReactNode;
  /** "field" names the second field, to prove an explicit ref still wins. */
  initialFocus?: "field";
}) {
  const [open, setOpen] = useState(true);
  const secondRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title="Take “About” out of the menu?"
      initialFocusRef={initialFocus === "field" ? secondRef : undefined}
      actions={
        <>
          <button type="button" className="btn btn-destructive-solid" onClick={() => setOpen(false)}>
            Take it out
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </>
      }
    >
      {body === "two-fields" ? (
        <>
          <input aria-label="First" />
          <input aria-label="Second" ref={secondRef} />
        </>
      ) : (
        body
      )}
    </Dialog>
  );
}

describe("a dialog that names no initial focus opens on the way out", () => {
  it("🛑 a confirm with no body: focus is Cancel and not “Take it out”", async () => {
    await render(<Confirm body={null} />);
    expect(focused()).toBe("button:Cancel");
  });

  it("a body of sentences is not focusable, so it is still Cancel", async () => {
    // WebsiteMenu, PageEditor and PeopleList all pass a <ul> or a <p>.
    await render(
      <Confirm
        body={
          <ul>
            <li>About leaves the top menu.</li>
            <li>The 6 pages under it stay at their addresses.</li>
          </ul>
        }
      />,
    );
    expect(focused()).toBe("button:Cancel");
  });

  it("🛑 a LINK in the body is not a field — the export dialogs each carry one", async () => {
    // ExportAttendeesDialog and ExportWebsiteDialog render <ExportDocsLink/>
    // above their actions. A first-focusable fallback would focus that link; a
    // naive "first focusable in the actions" rule would focus "Download the
    // export". Neither is why the dialog was opened.
    await render(
      <Confirm
        body={
          <p>
            One CSV. <a href="/docs/exports">What is in an export</a>
          </p>
        }
      />,
    );
    expect(focused()).toBe("button:Cancel");
  });

  it("skips a disabled confirming action rather than landing on it", async () => {
    // "Delete /about?" renders its Delete disabled while the page is in the
    // menu — a disabled button cannot take focus, and the answer must still be
    // the way out rather than <body>.
    function Blocked() {
      return (
        <Dialog
          open
          onClose={() => {}}
          title="Delete /about?"
          actions={
            <>
              <button type="button" className="btn btn-destructive-solid" disabled>
                Delete
              </button>
              <button type="button" className="btn btn-ghost">
                Cancel
              </button>
            </>
          }
        >
          {null}
        </Dialog>
      );
    }
    await render(<Blocked />);
    expect(focused()).toBe("button:Cancel");
  });

  it("a dialog with one action opens on it — Close is both the confirm and the way out", async () => {
    function Review() {
      return (
        <Dialog
          open
          onClose={() => {}}
          title="Version history"
          size="inventory"
          actions={
            <button type="button" className="btn btn-ghost">
              Close
            </button>
          }
        >
          {/* PageEditor's history list: every row offers "Restore into draft",
              which overwrites the editor's draft. It is the first focusable
              in the surface, so focusing it would let Enter twice replace
              what the writer had typed. */}
          <ul>
            <li>
              <button type="button">Restore into draft</button>
            </li>
          </ul>
        </Dialog>
      );
    }
    await render(<Review />);
    expect(focused()).toBe("button:Close");
  });
});

describe("a dialog with something to type opens on the field", () => {
  it("the first field in the body, not the way out", async () => {
    await render(<Confirm body={<input aria-label="Cancellation reason" />} />);
    expect(focused()).toBe("input:Cancellation reason");
  });

  it("a <select> counts — Harbour access is a role picker with nothing to type", async () => {
    await render(
      <Confirm
        body={
          <select aria-label="Role">
            <option>Registrar</option>
          </select>
        }
      />,
    );
    expect(focused()).toBe("select:Role");
  });

  it("initialFocusRef wins, so a dialog can open on a field other than the first", async () => {
    await render(<Confirm body="two-fields" initialFocus="field" />);
    expect(focused()).toBe("input:Second");
  });

  it("and without it the FIRST field is the answer", async () => {
    await render(<Confirm body="two-fields" />);
    expect(focused()).toBe("input:First");
  });
});

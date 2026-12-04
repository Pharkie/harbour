// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useConfirm, type ConfirmRequest } from "../../src/admin/useConfirm";

// 🛑 A CONFIRMATION IS A PROMISE, AND A PROMISE CAN BE LEFT UNRESOLVED.
//
// `window.confirm` blocks the thread and hands back a boolean: nothing can
// leak. `useConfirm` hands back a promise, so every route out of the dialog —
// the confirming button, the way out, Esc, the backdrop — has to settle it, or
// the caller awaits forever with nothing on screen, and the act it guards
// simply never happens and never says why.
//
// This RENDERS rather than reading source, the same choice as
// dialog-focus-return.test.tsx and for the same reason: the defect would be in
// what the hook does, not in what a caller authored.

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

/** Dialog takes initial focus on a `setTimeout(0)`, so let it. */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const button = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
const surface = (): HTMLElement | null => document.querySelector('[role="dialog"]');
const backdrop = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>(".dialog-scrim > button")!;
const field = (): HTMLInputElement | null => document.querySelector<HTMLInputElement>('[role="dialog"] input');

/** What every caller does: hold the hook, render its dialog, ask on a click. */
function Harness({ request, onAnswer }: { request: ConfirmRequest; onAnswer: (ok: boolean) => void }) {
  const { confirm, confirmDialog } = useConfirm();
  return (
    <div>
      <button type="button" onClick={() => void confirm(request).then(onAnswer)}>
        Ask
      </button>
      {confirmDialog}
    </div>
  );
}

const PLAIN: ConfirmRequest = {
  title: "Delete this note",
  facts: ["Nothing restores it."],
  confirmLabel: "Delete the note",
  cancelLabel: "Keep it",
};

const GATED: ConfirmRequest = {
  title: "Delete 12 articles",
  typeToConfirm: "12",
  confirmLabel: "Delete 12 articles",
  cancelLabel: "Keep them",
};

/** Open the question and hand back the promise's answer as it arrives. */
async function ask(request: ConfirmRequest): Promise<{ answers: boolean[] }> {
  const answers: boolean[] = [];
  await render(<Harness request={request} onAnswer={(ok) => answers.push(ok)} />);
  await act(async () => {
    button("Ask").click();
  });
  await settle();
  return { answers };
}

/** Let the `.then` on the caller's promise run. */
const flush = (): Promise<void> => act(async () => undefined);

/**
 * Type into the confirm field.
 *
 * 🛑 THROUGH THE PROTOTYPE SETTER, NOT `input.value = …`. React installs a value
 * tracker on every controlled input and compares against it before it raises a
 * change; assigning to the element's own `value` property updates that tracker
 * first, so React concludes nothing changed and the handler never runs. Every
 * gate assertion would then pass for the wrong reason: the button stays dark
 * because nothing has been typed at all, not because the answer is wrong.
 */
const type = (value: string): Promise<void> =>
  act(async () => {
    const input = field()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("useConfirm settles its promise by every route out", () => {
  it("the confirming button answers true, and the dialog goes", async () => {
    const { answers } = await ask(PLAIN);
    expect(surface(), "the question is on screen").not.toBeNull();
    await act(async () => {
      button("Delete the note").click();
    });
    await flush();
    expect(answers).toEqual([true]);
    expect(surface()).toBeNull();
  });

  it("the way out answers false", async () => {
    const { answers } = await ask(PLAIN);
    await act(async () => {
      button("Keep it").click();
    });
    await flush();
    expect(answers).toEqual([false]);
    expect(surface()).toBeNull();
  });

  it("Escape answers false — the safe direction, without a click", async () => {
    const { answers } = await ask(PLAIN);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(answers).toEqual([false]);
    expect(surface()).toBeNull();
  });

  it("the backdrop answers false, like Escape", async () => {
    const { answers } = await ask(PLAIN);
    await act(async () => {
      backdrop().click();
    });
    await flush();
    expect(answers).toEqual([false]);
    expect(surface()).toBeNull();
  });
});

describe("the copy is the caller's, and the facts are stated", () => {
  it("states the act in the title and the facts under it", async () => {
    await ask(PLAIN);
    expect(surface()!.textContent).toContain("Delete this note");
    expect(surface()!.textContent).toContain("Nothing restores it.");
  });

  it("a question with no facts renders no body band", async () => {
    // The band is 40px of nothing with a rule above it — see the note in
    // Dialog.tsx. A confirm that is only a question and two answers must not
    // grow one just because it went through the shared hook.
    await ask({ title: "Remove this member’s photo", confirmLabel: "Remove the photo", cancelLabel: "Keep it" });
    expect(document.querySelector(".dialog-body")).toBeNull();
  });

  it("focus lands on the way out, never on the confirming button", async () => {
    // §23: a dialog that opens with the irreversible action focused can be
    // triggered by the return-key reflex from the keystroke that opened it.
    await ask(PLAIN);
    expect(document.activeElement?.textContent?.trim()).toBe("Keep it");
  });
});

describe("type-to-confirm gates the button", () => {
  it("starts disabled and opens on the exact answer", async () => {
    await ask(GATED);
    const go = button("Delete 12 articles");
    expect(go.disabled, "the gate is shut before anything is typed").toBe(true);

    // Wrong answer, right shape: still shut. And the field really took it, so
    // this is the gate refusing rather than nothing having happened.
    await type("21");
    expect(field()!.value).toBe("21");
    expect(button("Delete 12 articles").disabled).toBe(true);

    // Trimmed, like `typedNameMatches` — the gate tests intent, not typing.
    await type(" 12 ");
    expect(button("Delete 12 articles").disabled).toBe(false);
  });

  it("focus lands in the field, and the field is empty on every open", async () => {
    const answers: boolean[] = [];
    await render(<Harness request={GATED} onAnswer={(ok) => answers.push(ok)} />);
    await act(async () => {
      button("Ask").click();
    });
    await settle();
    expect(document.activeElement).toBe(field());

    await type("12");
    expect(button("Delete 12 articles").disabled, "the gate opened before it was closed again").toBe(false);
    await act(async () => {
      button("Keep them").click();
    });
    await flush();

    // 🛑 REOPENED, THE GATE IS SHUT AGAIN. A `typed` that survived the close
    // would leave the second question pre-answered by the first — which is the
    // gate answering itself.
    await act(async () => {
      button("Ask").click();
    });
    await settle();
    expect(field()!.value).toBe("");
    expect(button("Delete 12 articles").disabled).toBe(true);
  });
});

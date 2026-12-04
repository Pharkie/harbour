// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { usePrompt, type PromptRequest } from "../../src/admin/usePrompt";

// 🛑 A PROMPT IS A PROMISE NOW, AND IT CARRIES A VALUE RATHER THAN A BOOLEAN.
//
// `window.prompt` blocks the thread and hands back a string or `null`, so
// nothing can leak and nothing can be misread. `usePrompt` hands back a
// promise, so every route out of the dialog — the confirming button, the way
// out, Esc, the backdrop — has to settle it, or the caller awaits forever with
// nothing on screen and the act it is collecting a name for simply never
// happens.
//
// The second thing it does that a native prompt cannot is REFUSE IN PLACE:
// a caller of a native prompt validates after the box has taken the answer
// away, so a link address missing its `https://` has to be typed again from
// nothing. So the tests below assert the value survives the refusal, not just
// that the refusal appears.
//
// This RENDERS rather than reading source, the same choice as
// use-confirm.test.tsx and for the same reason: the defect would be in what the
// hook does, not in what a caller authored.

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
const field = (): HTMLInputElement => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
const alert = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="dialog"] [role="alert"]');

/** What every caller does: hold the hook, render its dialog, ask on a click. */
function Harness({ request, onAnswer }: { request: PromptRequest; onAnswer: (value: string | null) => void }) {
  const { prompt, promptDialog } = usePrompt();
  return (
    <div>
      <button type="button" onClick={() => void prompt(request).then(onAnswer)}>
        Ask
      </button>
      {promptDialog}
    </div>
  );
}

const NAME: PromptRequest = {
  title: "Name this segment",
  label: "Segment name",
  submitLabel: "Name the segment",
  cancelLabel: "Don’t save it",
  validate: (v) => (v ? null : "Give the segment a name."),
};

const LINK: PromptRequest = {
  title: "Add a link",
  label: "Link address",
  initialValue: "https://",
  submitLabel: "Add the link",
  cancelLabel: "Don’t add it",
  validate: (v) => (/^(https?:\/\/|mailto:|\/)/i.test(v) ? null : "A link has to start with https://, mailto: or / for a page on this site."),
};

/** Open the question and collect what the promise resolves to. */
async function ask(request: PromptRequest): Promise<{ answers: (string | null)[] }> {
  const answers: (string | null)[] = [];
  await render(<Harness request={request} onAnswer={(v) => answers.push(v)} />);
  await act(async () => {
    button("Ask").click();
  });
  await settle();
  return { answers };
}

/** Let the `.then` on the caller's promise run. */
const flush = (): Promise<void> => act(async () => undefined);

/**
 * Type into the field.
 *
 * 🛑 THROUGH THE PROTOTYPE SETTER, NOT `input.value = …`. React installs a value
 * tracker on every controlled input and compares against it before it raises a
 * change; assigning to the element's own `value` property updates that tracker
 * first, so React concludes nothing changed and the handler never runs. The
 * same trap use-confirm.test.tsx documents, and it passes every assertion for
 * the wrong reason if you fall into it.
 */
const type = (value: string): Promise<void> =>
  act(async () => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("usePrompt settles its promise by every route out", () => {
  it("the confirming button answers with the value, trimmed, and the dialog goes", async () => {
    const { answers } = await ask(NAME);
    expect(surface(), "the question is on screen").not.toBeNull();
    // Trimmed here, so no caller has to remember `.trim()`.
    await type("  Lapsed London  ");
    await act(async () => {
      button("Name the segment").click();
    });
    await flush();
    expect(answers).toEqual(["Lapsed London"]);
    expect(surface()).toBeNull();
  });

  it("the way out answers null", async () => {
    const { answers } = await ask(NAME);
    await type("Lapsed London");
    await act(async () => {
      button("Don’t save it").click();
    });
    await flush();
    // 🛑 null, NOT "". A caller tests `=== null` for "they backed out", because
    // an empty string is a value a caller may legitimately be handed.
    expect(answers).toEqual([null]);
    expect(surface()).toBeNull();
  });

  it("Escape answers null — the safe direction, without a click", async () => {
    const { answers } = await ask(NAME);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(answers).toEqual([null]);
    expect(surface()).toBeNull();
  });

  it("the backdrop answers null, like Escape", async () => {
    const { answers } = await ask(NAME);
    await act(async () => {
      backdrop().click();
    });
    await flush();
    expect(answers).toEqual([null]);
    expect(surface()).toBeNull();
  });

  it("Return in the field submits it — a one-field dialog is a form in all but the tag", async () => {
    const { answers } = await ask(NAME);
    await type("Lapsed London");
    await act(async () => {
      field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();
    expect(answers).toEqual(["Lapsed London"]);
    expect(surface()).toBeNull();
  });
});

describe("a refusal happens IN the dialog, with the value still in the box", () => {
  it("keeps the question open, keeps what was typed, and states the mistake", async () => {
    const { answers } = await ask(LINK);
    await type("example.org");
    await act(async () => {
      button("Add the link").click();
    });
    await flush();

    // Nothing resolved, so the caller has not acted on a bad address.
    expect(answers, "a refused value must not settle the promise").toEqual([]);
    expect(surface(), "the question stays open to be corrected").not.toBeNull();
    // 🛑 THE WHOLE POINT: the address is still there. Under `window.prompt` the
    // box closes before the answer can be checked, so correcting it means
    // typing all of it again.
    expect(field().value).toBe("example.org");
    expect(alert()?.textContent).toContain("A link has to start with https://");

    // The field points at its own refusal, so it is read back when focus
    // returns to the box and not only when it appears.
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(field().getAttribute("aria-describedby")).toBe(alert()!.id);
    expect(alert()!.id, "the refusal needs an id for the field to point at").not.toBe("");

    // Corrected in place, and away it goes.
    await type("https://example.org");
    await act(async () => {
      button("Add the link").click();
    });
    await flush();
    expect(answers).toEqual(["https://example.org"]);
    expect(surface()).toBeNull();
  });

  it("an empty answer is refused by the caller's rule, not accepted as a value", async () => {
    // The native prompt returned "" for an empty box and every call site read
    // it as falsy and gave up in silence. A rule that names the mistake is the
    // replacement.
    const { answers } = await ask(NAME);
    await act(async () => {
      button("Name the segment").click();
    });
    await flush();
    expect(answers).toEqual([]);
    expect(alert()?.textContent).toBe("Give the segment a name.");
  });
});

describe("the field is a field", () => {
  it("carries the caller's label as its accessible name", async () => {
    // A native prompt's box has no label at all — the question is a sentence
    // printed above it, which is not a name anything can read back.
    await ask(NAME);
    expect(field().labels?.[0]?.textContent).toBe("Segment name");
  });

  it("focus lands in the field and the prefilled value is selected", async () => {
    // Selected because `window.prompt` selected it: an existing link address is
    // something to replace by typing, not something to clear first.
    await ask(LINK);
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe("https://");
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, "https://".length]);
  });

  it("reopening starts from the request again, with the last refusal gone", async () => {
    const answers: (string | null)[] = [];
    await render(<Harness request={LINK} onAnswer={(v) => answers.push(v)} />);
    await act(async () => {
      button("Ask").click();
    });
    await settle();
    await type("nope");
    await act(async () => {
      button("Add the link").click();
    });
    await flush();
    expect(alert(), "refused, so there is something to leave behind").not.toBeNull();
    await act(async () => {
      button("Don’t add it").click();
    });
    await flush();

    // 🛑 A `value` OR AN `error` THAT SURVIVED THE CLOSE would open the second
    // question pre-answered by the first — and pre-refused.
    await act(async () => {
      button("Ask").click();
    });
    await settle();
    expect(field().value).toBe("https://");
    expect(alert()).toBeNull();
  });
});

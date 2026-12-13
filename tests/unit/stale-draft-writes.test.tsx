// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 🛑 A DRAFT SETTER MUST READ THE DRAFT IT IS ABOUT TO REPLACE.
//
// `setDraft({ ...draft, ...patch })` spreads the object THIS RENDER closed over.
// Any second write that reaches the same state without a render in between —
// another write in the same React batch, or a write from a callback created in
// an earlier render — spreads the same stale object, and whichever landed first
// is discarded with no error anywhere. The fix everywhere is the functional
// form, `setDraft((d) => ({ ...d, ...patch }))`.
//
// This file proves the mechanism on real components rather than asserting the
// spelling: `tests/unit/functional-state-updates.test.ts` does the spelling, and
// the two are deliberately different instruments. The case below needs no
// batching at all — the postcode lookup is asynchronous, so the callback that
// writes the town was authored several renders before it runs.

const lookupPostcode = vi.fn();
const searchPostcodes = vi.fn();

vi.mock("../../src/lib/postcode-lookup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/postcode-lookup")>()),
  lookupPostcode: (...args: unknown[]) => lookupPostcode(...args),
  searchPostcodes: (...args: unknown[]) => searchPostcodes(...args),
}));

const { VenueManager } = await import("../../src/admin/VenueManager");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  lookupPostcode.mockReset();
  searchPostcodes.mockReset();
});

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

/** Type the way a person does: React listens for `input`, not for assignment. */
async function typeInto(el: HTMLInputElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** PostcodeInput debounces its lookups; let the timer and its promise land. */
async function settle(ms = 260): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

const field = (placeholder: string): HTMLInputElement =>
  document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;

const button = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;

/** "Manage venues" is the venue list's last entry. */
const manageVenues = (): Promise<void> =>
  act(async () => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Venue"]')!;
    select.value = "__manage__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

const click = (el: HTMLElement): Promise<void> =>
  act(async () => {
    el.click();
  });

/** The suggestion list commits on mousedown, so it beats the field's blur. */
const pick = (el: HTMLElement): Promise<void> =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });

describe("a venue draft survives the postcode lookup's late reply", () => {
  it.each(["clear", "replace", "reopen"])("ignores an old town and postcode after %s", async (action) => {
    const pending = Promise.withResolvers<{ postcode: string; town: string }>();
    lookupPostcode.mockReturnValueOnce(pending.promise);
    searchPostcodes.mockResolvedValue(["SW1A 1AA"]);
    await render(<VenueManager venues={[]} setVenues={() => {}} value={null} onChange={() => {}} />);
    await manageVenues();
    await click(button("+ New venue"));

    if (action === "clear") {
      await typeInto(field("Postcode"), "SW1A 1AA");
      await settle();
      await typeInto(field("Postcode"), "");
    } else {
      await typeInto(field("Postcode"), "SW1A");
      await settle();
      await pick(document.querySelector<HTMLElement>('[role="option"]')!);
      if (action === "reopen") {
        await click(button("Cancel"));
        await click(button("+ New venue"));
      } else {
        await typeInto(field("Postcode"), "N5 1CK");
      }
    }
    expect(lookupPostcode).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve({ postcode: "SW1A 1AA", town: "London" });
    });
    expect(field("Postcode").value).toBe(action === "replace" ? "N5 1CK" : "");
    expect(field("City").value).toBe("");
  });

  it("🛑 keeps a name typed while the lookup was still in flight", async () => {
    searchPostcodes.mockResolvedValue(["SW1A 1AA"]);
    // Held open deliberately: the gap between picking a postcode and the town
    // coming back is exactly the window in which someone carries on typing.
    let resolveLookup: (d: { postcode: string; town: string | null; latitude: null; longitude: null }) => void = () => {};
    lookupPostcode.mockReturnValue(new Promise((r) => (resolveLookup = r)));

    await render(<VenueManager venues={[]} setVenues={() => {}} value={null} onChange={() => {}} />);
    await manageVenues();
    await click(button("+ New venue"));

    await typeInto(field("Postcode"), "SW1A");
    await settle();

    const option = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("SW1A 1AA"));
    expect(option, "the suggestion list never opened — the rest of this case proves nothing").toBeDefined();
    await pick(option as HTMLElement);

    // The reply has not arrived yet. This is the typing that must not be lost.
    await typeInto(field("Venue name"), "Friends House");
    expect(field("Venue name").value).toBe("Friends House");

    await act(async () => {
      resolveLookup({ postcode: "SW1A 1AA", town: "London", latitude: null, longitude: null });
    });
    await settle(0);

    expect(field("Venue name").value, "the late town write spread a draft from before the name was typed").toBe("Friends House");
    expect(field("City").value).toBe("London");
    expect(field("Postcode").value).toBe("SW1A 1AA");
  });

  it("keeps an address typed while the lookup was still in flight", async () => {
    searchPostcodes.mockResolvedValue(["N5 1CK"]);
    let resolveLookup: (d: { postcode: string; town: string | null; latitude: null; longitude: null }) => void = () => {};
    lookupPostcode.mockReturnValue(new Promise((r) => (resolveLookup = r)));

    await render(<VenueManager venues={[]} setVenues={() => {}} value={null} onChange={() => {}} />);
    await manageVenues();
    await click(button("+ New venue"));

    await typeInto(field("Postcode"), "N5 1");
    await settle();
    const option = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("N5 1CK"));
    expect(option).toBeDefined();
    await pick(option as HTMLElement);

    await typeInto(field("Address"), "173 Blackstock Road");

    await act(async () => {
      resolveLookup({ postcode: "N5 1CK", town: "London", latitude: null, longitude: null });
    });
    await settle(0);

    expect(field("Address").value).toBe("173 Blackstock Road");
    expect(field("City").value).toBe("London");
  });

  it("still offers the town, and still refuses to overwrite one already typed", async () => {
    searchPostcodes.mockResolvedValue(["N5 1CK"]);
    lookupPostcode.mockResolvedValue({ postcode: "N5 1CK", town: "London", latitude: null, longitude: null });

    await render(<VenueManager venues={[]} setVenues={() => {}} value={null} onChange={() => {}} />);
    await manageVenues();
    await click(button("+ New venue"));

    await typeInto(field("City"), "Islington");
    await typeInto(field("Postcode"), "N5 1");
    await settle();
    const option = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("N5 1CK"));
    expect(option).toBeDefined();
    await pick(option as HTMLElement);
    await settle(0);

    // The comment on `onResolved` promises this: offer it, never overwrite.
    expect(field("City").value).toBe("Islington");
  });
});

// @vitest-environment happy-dom
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { PriceField } from "../../src/admin/settingsFields";
import { PRICE_MISSING, priceRefusalStands, refuseMissingPrices, TicketTierRows, type EditorTier } from "../../src/admin/event/TicketTierRows";
import { penniesToPounds, poundsToPennies } from "../../src/lib/format";

// 🛑 TYPED ONE KEY AT A TIME, BECAUSE THAT IS THE ONLY WAY THE BUG SHOWS.
//
// A pennies-backed money box (a ticket type's price, the journal prices, the
// UKCP fee) redrawn from pennies on every keystroke loses the point: "7." is
// 700 pennies, which draws as "7", so the point vanishes under the cursor and
// 7.50 goes in as £750. Setting the whole value at once (a paste, or
// Playwright's `fill`) parses "7.50" in one go and passes, so a spec that
// fills a price never sees it. So `press` below appends to whatever the box
// ACTUALLY holds after each render, exactly as a keyboard does.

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

const setValue = (el: HTMLInputElement, value: string) => Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);

/** One key at a time, each appended to what the box holds after React has
 *  re-rendered from the last one. */
async function press(el: HTMLInputElement, keys: string): Promise<void> {
  for (const k of keys) {
    await act(async () => {
      setValue(el, el.value + k);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

/** Select-all and Delete: the box emptied in one input event. */
async function clear(el: HTMLInputElement): Promise<void> {
  await act(async () => {
    setValue(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function blur(el: HTMLInputElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

const box = (name: string): HTMLInputElement | null => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);
const freeBox = (): HTMLInputElement => document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Free"]')!;

const tier = (patch: Partial<EditorTier> = {}): EditorTier => ({ label: "Standard", pricePennies: 0, audience: "public", eligibility: null, concession: false, ...patch });

/** The tier table as its callers hold it: an updater-taking setter over state,
 *  with the latest list readable after each act. */
async function renderTiers(initial: EditorTier[]): Promise<{ tiers: () => EditorTier[] }> {
  let latest = initial;
  function Harness() {
    const [tiers, setTiers] = useState(initial);
    latest = tiers;
    return <TicketTierRows tiers={tiers} setTiers={setTiers} />;
  }
  await render(<Harness />);
  return { tiers: () => latest };
}

describe("poundsToPennies", () => {
  it.each([
    ["7.50", 750],
    ["7.5", 750],
    ["£7.50", 750],
    ["7", 700],
    ["0.29", 29],
    ["1,250", 125_000],
    [" 12.50 ", 1250],
    ["", 0],
    ["£", 0],
    ["abc", 0],
  ])("%j is %i pennies", (typed, pennies) => {
    expect(poundsToPennies(typed)).toBe(pennies);
  });

  it("reads back what penniesToPounds writes", () => {
    for (const p of [1, 29, 700, 750, 1250, 99_999]) expect(poundsToPennies(penniesToPounds(p))).toBe(p);
  });
});

describe("a ticket type's £ box, typed one key at a time", () => {
  it.each([
    ["7.50", 750, "7.50"],
    ["7.5", 750, "7.50"],
    ["£7.50", 750, "7.50"],
    ["7", 700, "7"],
  ])("🛑 %j is kept as typed, stored as %i pennies, and settles as %j", async (typed, pennies, settled) => {
    const t = await renderTiers([tier({ pricePennies: 1000 })]);
    const price = box("Price in pounds")!;
    await clear(price);
    await press(price, typed);
    expect(price.value, "the box redrew itself from pennies mid-typing").toBe(typed);
    expect(t.tiers()[0]!.pricePennies).toBe(pennies);
    await blur(price);
    expect(box("Price in pounds")!.value).toBe(settled);
  });

  it("cleared to retype, the box stays and Free stays unticked", async () => {
    const t = await renderTiers([tier({ pricePennies: 700 })]);
    await clear(box("Price in pounds")!);
    expect(box("Price in pounds"), "clearing the box took it away").not.toBeNull();
    expect(freeBox().checked).toBe(false);
    expect(t.tiers()[0]!.pricePennies).toBe(0);
    await press(box("Price in pounds")!, "8.25");
    expect(t.tiers()[0]!.pricePennies).toBe(825);
  });

  it("removing a row does not hand its open £ box to the row below", async () => {
    const t = await renderTiers([tier({ label: "Early", pricePennies: 500 }), tier({ label: "Free" })]);
    // Typing into row 0 holds it priced by intent, as well as by price.
    await clear(box("Price in pounds")!);
    await press(box("Price in pounds")!, "5");
    await blur(box("Price in pounds")!);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Remove ticket type"]')!.click();
    });
    expect(t.tiers().map((x) => x.label)).toEqual(["Free"]);
    expect(freeBox().checked).toBe(true);
    expect(box("Price in pounds")).toBeNull();
  });

  it("Free ticked stores 0 and takes the £ box away; unticked, the box comes back empty", async () => {
    const t = await renderTiers([tier({ pricePennies: 1200 })]);
    expect(freeBox().checked).toBe(false);
    await act(async () => {
      freeBox().click();
    });
    expect(t.tiers()[0]!.pricePennies).toBe(0);
    expect(box("Price in pounds")).toBeNull();
    await act(async () => {
      freeBox().click();
    });
    expect(freeBox().checked).toBe(false);
    expect(box("Price in pounds")!.value).toBe("");
  });

  it("a type added here asks for its price rather than starting free", async () => {
    const t = await renderTiers([tier({ pricePennies: 1200 })]);
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "+ Add ticket type")!.click();
    });
    expect(t.tiers()).toHaveLength(2);
    const frees = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][aria-label="Free"]');
    expect(frees[1]!.checked).toBe(false);
    expect(document.querySelectorAll('input[aria-label="Price in pounds"]')).toHaveLength(2);
  });
});

describe("a ticket type with Free unticked and no price", () => {
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('input[aria-label="Price in pounds"]')];

  it("🛑 is refused rather than saved as free: each such row is marked, the rest left alone", () => {
    const refused = refuseMissingPrices([tier({ pricePennies: 1200 }), tier({ label: "Early booking", priceOpen: true }), tier({ label: "Speakers" })]);
    expect(refused?.map((t) => t.priceRefused === true)).toEqual([false, true, false]);
    expect(priceRefusalStands(refused!)).toBe(true);
    // Priced, or free with Free ticked: nothing to refuse.
    expect(refuseMissingPrices([tier({ pricePennies: 1200 }), tier({ label: "Speakers" })])).toBeNull();
  });

  it("a priced type's £ box cleared and left empty is refused too", async () => {
    const t = await renderTiers([tier({ pricePennies: 700 })]);
    await clear(box("Price in pounds")!);
    expect(refuseMissingPrices(t.tiers())).not.toBeNull();
  });

  it("the refusal shows under its own £ box, and typing a price takes it off", async () => {
    const t = await renderTiers([tier({ pricePennies: 1200 }), tier({ label: "Early booking", priceOpen: true, priceRefused: true })]);
    expect(boxes()[0]!.hasAttribute("aria-invalid")).toBe(false);
    expect(boxes()[1]!.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(boxes()[1]!.getAttribute("aria-describedby")!)?.textContent).toBe(PRICE_MISSING);
    await press(boxes()[1]!, "9");
    expect(boxes()[1]!.hasAttribute("aria-invalid")).toBe(false);
    expect(document.body.textContent).not.toContain(PRICE_MISSING);
    expect(priceRefusalStands(t.tiers())).toBe(false);
  });

  it("ticking Free takes the refusal off with the £ box", async () => {
    const t = await renderTiers([tier({ label: "Speakers", priceOpen: true, priceRefused: true })]);
    expect(document.body.textContent).toContain(PRICE_MISSING);
    await act(async () => {
      freeBox().click();
    });
    expect(box("Price in pounds")).toBeNull();
    expect(document.body.textContent).not.toContain(PRICE_MISSING);
    expect(refuseMissingPrices(t.tiers())).toBeNull();
  });
});

describe("a settings price field, typed one key at a time", () => {
  it("🛑 keeps the point and stores 7.50 as 750, blank as not set", async () => {
    let pennies: number | null = 1000;
    function Harness() {
      const [p, setP] = useState<number | null>(pennies);
      pennies = p;
      return <PriceField label="Single-article price (£)" pennies={p} onChange={setP} />;
    }
    await render(<Harness />);
    const field = document.querySelector<HTMLInputElement>('input[placeholder="Not set"]')!;
    await clear(field);
    expect(pennies).toBeNull();
    await press(field, "7.50");
    expect(field.value).toBe("7.50");
    expect(pennies).toBe(750);
  });
});

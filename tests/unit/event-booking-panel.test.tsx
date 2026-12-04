// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import EventBooking from "../../src/components/EventBooking";

// The event booking panel, RENDERED: what a reader meets is decided by the
// component, so the tests drive the component rather than reading its source.
//
// Three things a reader was told or offered that were not true:
//  - a past or cancelled event listed its rates as rows to choose, with a
//    "sign in or join" link on them, above a disabled "Booking closed";
//  - a guest who booked was told the booking is "on your account", and has no
//    account to sign in to;
//  - the phone sheet says it is modal and let Tab walk off its end into the
//    page under the backdrop.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const TIERS: ComponentProps<typeof EventBooking>["tiers"] = [
  { label: "Member", pricePennies: 1200, audience: "members", eligibility: null },
  { label: "Standard", pricePennies: 1800, audience: "public", eligibility: null },
];

type Props = ComponentProps<typeof EventBooking>;
const base: Props = { eventId: "11111111-1111-1111-1111-111111111111", slug: "anxiety", tiers: TIERS, isPast: false, memberOnly: false, signedIn: false, isMember: false, freePlace: false };

async function render(props: Partial<Props>): Promise<void> {
  host = document.createElement("div");
  // Something focusable OUTSIDE the panel, standing for the page under the
  // backdrop: the link Tab must never reach while the sheet is open.
  const behind = document.createElement("a");
  behind.href = "/events";
  behind.textContent = "Events";
  document.body.append(host, behind);
  root = createRoot(host);
  await act(async () => {
    root!.render(<EventBooking {...base} {...props} />);
  });
}

const panel = (): HTMLElement => document.getElementById("event-booking-panel")!;
const pressKey = async (key: string, shiftKey = false) => {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
  });
};

describe("a past or cancelled event lists no rate to choose", () => {
  for (const [what, props] of [
    ["past", { isPast: true }],
    ["cancelled", { cancelled: true }],
  ] as const) {
    it(`a ${what} event: no rate rows, no price, the closed button alone`, async () => {
      await render(props);
      const p = panel();
      expect(p.querySelectorAll('input[name="ticketLabel"]'), "a rate row is a radio to choose").toHaveLength(0);
      expect(p.textContent).not.toContain("£12");
      expect(p.textContent).not.toContain("£18");
      expect(p.querySelector('a[href^="/sign-in"]'), "no way in to an event that is over").toBeNull();
      const submit = p.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toBe(what === "past" ? "Booking closed" : "Event cancelled");
    });
  }

  it("a past members' event offers a visitor no sign-in to book it", async () => {
    await render({ isPast: true, memberOnly: true, tiers: [TIERS[0]!] });
    expect(panel().textContent).toContain("This event has passed");
    expect(panel().textContent).not.toContain("Sign in to book your place");
    expect(panel().querySelector('a[href^="/sign-in"]')).toBeNull();
  });

  it("an event still on sale keeps its rates", async () => {
    await render({});
    expect(panel().querySelectorAll('input[name="ticketLabel"]')).toHaveLength(2);
  });
});

describe("the Booked confirmation says where the booking is, truly for each reader", () => {
  it("a member is pointed at their account", async () => {
    await render({ signedIn: true, isMember: true, initialBooked: true, tiers: [{ ...TIERS[0]!, pricePennies: 0 }] });
    const status = panel().querySelector('[role="status"]')!;
    expect(status.textContent).toContain("It’s in your account.");
    expect(status.querySelector('a[href="/account"]')?.textContent).toBe("your account");
    expect(status.textContent).not.toContain("Your bookings");
  });

  it("a guest, who has no account, is told about the email instead", async () => {
    await render({ signedIn: false, initialBooked: true, tiers: [{ ...TIERS[1]!, pricePennies: 0 }] });
    const status = panel().querySelector('[role="status"]')!;
    expect(status.textContent).toContain("We’ll email you a confirmation.");
    expect(status.textContent).not.toMatch(/account/i);
    expect(status.querySelector('a[href="/account"]')).toBeNull();
  });
});

describe("the phone booking sheet holds the focus while it is open", () => {
  async function openSheet() {
    await render({ tiers: [{ label: "Standard", pricePennies: 0, audience: "public", eligibility: null }] });
    const bar = document.querySelector<HTMLButtonElement>('button[aria-controls="event-booking-panel"]')!;
    expect(bar, "the bar exists once the island has mounted").toBeTruthy();
    await act(async () => bar.click());
    expect(panel().getAttribute("aria-modal")).toBe("true");
    const close = panel().querySelector<HTMLButtonElement>('button[aria-label="Close booking"]')!;
    expect(document.activeElement, "focus lands on ✕ as the sheet opens").toBe(close);
    const submit = panel().querySelector<HTMLButtonElement>('button[type="submit"]')!;
    return { close, submit };
  }

  it("Tab off the last control wraps to ✕, and Shift+Tab off ✕ wraps to the last", async () => {
    const { close, submit } = await openSheet();
    act(() => submit.focus());
    await pressKey("Tab");
    expect(document.activeElement).toBe(close);
    await pressKey("Tab", true);
    expect(document.activeElement).toBe(submit);
  });

  it("leaves Tab alone between controls inside the sheet", async () => {
    await openSheet();
    const email = panel().querySelector<HTMLInputElement>('input[name="attendeeEmail"]')!;
    act(() => email.focus());
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      email.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented, "the browser's own Tab order applies inside the sheet").toBe(false);
    expect(document.activeElement).toBe(email);
  });

  it("focus found under the backdrop is brought back into the sheet", async () => {
    const { close } = await openSheet();
    const behind = document.querySelector<HTMLAnchorElement>('a[href="/events"]')!;
    act(() => behind.focus());
    await pressKey("Tab");
    expect(document.activeElement).toBe(close);
  });

  it("Escape closes it and gives the focus back to the bar that opened it", async () => {
    await openSheet();
    await pressKey("Escape");
    expect(panel().getAttribute("role")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector('button[aria-controls="event-booking-panel"]'));
  });
});

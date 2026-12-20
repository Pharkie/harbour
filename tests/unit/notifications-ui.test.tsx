// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Notifications } from "../../src/admin/Notifications";
import { NotificationsProvider } from "../../src/admin/notifications-context";
import type { NotificationItem, NotificationUpdate } from "../../src/lib/notifications";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const common = { role: "membership", state: "attention", updatedAt: "2026-12-20T10:00:00Z", version: 1, history: [] } as const;
const duplicate: NotificationItem = { ...common, history: [], id: "duplicates", kind: "duplicates", title: "Possible duplicate members", description: "3 groups to check", count: 3 };
const payment: NotificationItem = { ...common, history: [], id: "payment", kind: "payment", title: "Payment held", description: "Two payments for one renewal", amount: "£85.00", stripeRef: "pi_test", stripeUrl: "https://dashboard.stripe.com/payments/pi_test", canRefer: true, referTo: "treasurer" };

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

async function opened(items: NotificationItem[], path = "/notifications", onUpdate?: (update: NotificationUpdate) => NotificationItem[]) {
  let current = items;
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      current = onUpdate?.(JSON.parse(String(init.body))) ?? current;
      return new Response(JSON.stringify({ enabled: true, items: current }));
    }
    return new Response(JSON.stringify({ enabled: true, items: current }));
  });
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<MemoryRouter initialEntries={[path]}><NotificationsProvider><Notifications /></NotificationsProvider></MemoryRouter>);
  });
  return fetcher;
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
}

function detail() {
  return host?.querySelector("article");
}

describe("Notifications", () => {
  it("links the duplicate group to the existing People review", async () => {
    await opened([duplicate, payment]);
    expect(detail()?.textContent).toContain("3 groups remaining");
    expect(detail()?.querySelector("a")?.getAttribute("href")).toBe("/duplicates");
    expect(detail()?.querySelector("textarea")).toBeNull();
    expect(button("Needs attention 2")?.getAttribute("aria-selected")).toBe("true");
  });

  it("deep-links to a payment and refers only after confirmation", async () => {
    const updates: NotificationUpdate[] = [];
    const fetcher = await opened([duplicate, payment], "/notifications?id=payment", (update) => {
      updates.push(update);
      return [duplicate, { ...payment, state: "underway", version: 2, referredTo: "treasurer", referTo: undefined, canRefer: false, canUpdate: true, history: [{ at: common.updatedAt, role: "membership", actorName: "Alex Example", note: "Referred to Treasurer" }] }];
    });
    expect(detail()?.textContent).toContain("pi_test");
    expect(detail()?.querySelector("a")?.getAttribute("href")).toBe(payment.stripeUrl);
    expect(button("Refund £85.00 in Stripe…")).toBeUndefined();
    expect(detail()?.querySelector("textarea")).toBeNull();
    await act(async () => button("Refer to Treasurer…")!.click());
    expect(updates).toEqual([]);
    await act(async () => button("Refer to Treasurer")!.click());
    expect(updates).toEqual([{ id: "payment", action: "refer", version: 1 }]);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method !== "POST")).toHaveLength(1);
    expect(detail()?.textContent).toContain("Referred to");
    expect(detail()?.textContent).toContain("Alex Example");
    expect(button("Underway 1")?.getAttribute("aria-selected")).toBe("true");
    expect(detail()?.querySelector("textarea")).not.toBeNull();
  });

  it("offers referral back to the Membership Secretary and refreshes on a rejected stale action", async () => {
    const item = { ...payment, role: "treasurer", referTo: "membership" } as const;
    const fetcher = await opened([item], "/notifications?id=payment");
    expect(button("Refer to Membership Secretary…")).toBeDefined();
    await act(async () => button("Refer to Membership Secretary…")!.click());
    expect(button("Refer to Membership Secretary")).toBeDefined();

    fetcher.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "This notification has changed. Refresh and try again." }), { status: 400 }));
    fetcher.mockImplementationOnce(async () => new Response(JSON.stringify({ enabled: true, items: [{ ...item, state: "resolved", version: 2, canRefer: false }] })));
    await act(async () => button("Refer to Membership Secretary")!.click());
    expect(fetcher.mock.calls.filter(([, init]) => init?.method !== "POST")).toHaveLength(2);
    expect(button("Resolved 1")?.getAttribute("aria-selected")).toBe("true");
    expect(button("Refer to Membership Secretary…")).toBeUndefined();
    expect(host?.querySelector("[role=alert]")?.textContent).toContain("This notification has changed.");
  });

  it("shows progress actions only where the server permits them and honours the state tab", async () => {
    await opened([{ ...payment, state: "underway", canUpdate: true }], "/notifications?id=payment");
    expect(button("Underway 1")?.getAttribute("aria-selected")).toBe("true");
    expect(button("Save update")?.disabled).toBe(true);
    expect(button("Report outcome…")?.disabled).toBe(true);
    expect(button("Refund £85.00 in Stripe…")).toBeUndefined();
    await act(async () => button("Resolved 0")!.click());
    expect(host?.textContent).toContain("No resolved notifications yet.");
  });
});

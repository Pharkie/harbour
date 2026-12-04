// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STATUS_FOLLOWS_STRIPE, stripeCollects } from "../../src/lib/member-status";

// 🛑 THE RECORD'S STATUS PICKER OFFERS NO ENDING ON A MEMBERSHIP STRIPE IS
// STILL CHARGING. The picker writes the row and calls nobody, so "Auto-renewal
// off" or "Former member (lapsed)" there left Stripe charging, and the next paid
// invoice set the row back to Active. The service refuses both too
// (tests/integration/membership-status-guard.integration.test.ts); this is the
// half the office sees.

vi.mock("../../src/admin/useTiers", () => ({ useTiers: () => ({ tiers: [], error: null }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function picker(collects: boolean, action?: ReactNode) {
  const { MembershipFields } = await import("../../src/admin/MembershipFields");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MembershipFields value={{ ukcpRegistered: false, tierSlug: "uk-member", storedStatus: "active", renewalDate: "2027-03-01" }} onChange={() => {}} tierEditable={false} stripeCollects={collects} stripeAction={action} />,
    ),
  );
  const select = [...host.querySelectorAll("select")].find((s) => s.closest("label")?.textContent?.includes("Membership status"))!;
  return { select, values: [...select.querySelectorAll("option")].map((o) => o.value), text: host.textContent ?? "" };
}

describe("the record's Membership status picker", () => {
  it("offers no ending on a membership Stripe is still charging, and puts the action that ends it under the picker", async () => {
    const { select, values, text } = await picker(true, <button type="button">Turn off auto-renewal…</button>);
    expect(values).toEqual(["", "pending", "active"]);
    const action = [...host!.querySelectorAll("button")].find((b) => b.textContent === "Turn off auto-renewal…");
    expect(action).toBeDefined();
    // Outside the label, so it is not read as part of the picker's name.
    expect(select.closest("label")?.contains(action!)).toBe(false);
    // The action, not a sentence pointing at it.
    expect(text).not.toContain(STATUS_FOLLOWS_STRIPE);
  });

  it("offers every status on a membership nobody bills, with no action", async () => {
    const { values, text } = await picker(false, <button type="button">Turn off auto-renewal…</button>);
    expect(values).toEqual(["", "pending", "active", "lapsed", "cancelled"]);
    expect(text).not.toContain("Turn off auto-renewal");
  });
});

describe("stripeCollects", () => {
  const charging = { status: "active", renewalType: "auto", stripeSubscriptionId: "sub_1", cancelAt: null };

  it("is true of a running membership with a subscription nobody has stopped", () => {
    expect(stripeCollects(charging)).toBe(true);
    expect(stripeCollects({ ...charging, status: "pending" })).toBe(true);
  });

  it("is false once a cancel is scheduled, without a subscription, or on a manual renewal", () => {
    expect(stripeCollects({ ...charging, cancelAt: new Date("2027-03-01T00:00:00Z") })).toBe(false);
    expect(stripeCollects({ ...charging, stripeSubscriptionId: null })).toBe(false);
    expect(stripeCollects({ ...charging, renewalType: "manual" })).toBe(false);
  });

  it("is false of a membership that has already ended its mandate", () => {
    expect(stripeCollects({ ...charging, status: "cancelled" })).toBe(false);
    expect(stripeCollects({ ...charging, status: "lapsed" })).toBe(false);
  });
});

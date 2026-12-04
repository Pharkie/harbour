// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fullDayKey, longDayKey } from "../../src/lib/format";
import { lastDayPaidKey, memberSince, offersAutoRenewalOff, paidToKey, renewalDayKey } from "../../src/lib/member-admin";

// The record's Turn off auto-renewal: WHO is offered it, and what its dialog
// says. Through the API it is tests/integration/staff-autorenewal-off.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("offersAutoRenewalOff: when the record offers the action", () => {
  const collecting = { stripeCollects: true, filingState: "active" };

  it("offers it to the roles that may change tier, while Stripe collects", () => {
    expect(offersAutoRenewalOff("registration_admin", collecting)).toBe(true);
    expect(offersAutoRenewalOff("superadmin", collecting)).toBe(true);
  });

  it("not to a role without Change tier's permission, the Treasurer's included", () => {
    for (const role of ["treasurer", "registration_officer", "events_admin", "emails_admin", "website_editor"] as const) {
      expect(offersAutoRenewalOff(role, collecting), role).toBe(false);
    }
    expect(offersAutoRenewalOff(null, collecting)).toBe(false);
  });

  it("not where Stripe is not collecting, and not on an archived record", () => {
    expect(offersAutoRenewalOff("registration_admin", { stripeCollects: false, filingState: "active" })).toBe(false);
    expect(offersAutoRenewalOff("registration_admin", { stripeCollects: true, filingState: "archived" })).toBe(false);
  });
});

describe("its dialog", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.unstubAllGlobals();
  });

  const button = (label: string): HTMLButtonElement => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
  const radio = (label: string): HTMLInputElement =>
    [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((l) => l.textContent?.trim() === label)!.querySelector("input")!;
  const emailBox = () => radio("Email the member");
  const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

  async function opened(onDone = () => {}, renewalDate = "2027-05-06") {
    const { AutoRenewalOff } = await import("../../src/admin/AutoRenewalOff");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<AutoRenewalOff memberId="m1" name="Naomi Aldridge" renewalDate={renewalDate} actorName="Hazel Pryor" onDone={onDone} />);
    });
    await act(async () => button("Turn off auto-renewal…").click());
  }

  it("needs a reason before it can be turned off", async () => {
    await opened();
    expect(dialogText()).toContain("The membership runs to Wed 5 May 2027.");
    expect(button("Turn off auto-renewal").disabled).toBe(true);
    await act(async () => radio("The member asked us").click());
    expect(button("Turn off auto-renewal").disabled).toBe(false);
  });

  it("ticks Email the member, unticks it for a bereavement, and says nothing under either", async () => {
    await opened();
    expect(emailBox().type).toBe("checkbox");
    expect(emailBox().checked, "ticked before a reason is picked").toBe(true);
    await act(async () => radio("Bereavement").click());
    expect(emailBox().checked).toBe(false);
    await act(async () => radio("Correcting an office mistake").click());
    expect(emailBox().checked).toBe(true);
    await act(async () => radio("The member asked us").click());
    expect(emailBox().checked).toBe(true);
    // The box is the whole of it: no sentence under the controls.
    expect(dialogText()).not.toMatch(/is emailed|No email is sent/);
  });

  it("posts the reason, and hands back to the record when it is done", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, emailed: false }), { status: 200 });
    });
    const onDone = vi.fn();
    await opened(onDone);
    await act(async () => radio("Bereavement").click());
    await act(async () => button("Turn off auto-renewal").click());
    expect(calls).toEqual([{ url: "/api/members/m1/auto-renewal", body: { reason: "bereavement", email: false } }]);
    expect(onDone).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("posts the box as staff left it", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, emailed: true }), { status: 200 });
    });
    await opened();
    await act(async () => radio("Bereavement").click());
    await act(async () => emailBox().click());
    await act(async () => button("Turn off auto-renewal").click());
    await act(async () => button("Turn off auto-renewal…").click());
    await act(async () => radio("The member asked us").click());
    await act(async () => emailBox().click());
    await act(async () => button("Turn off auto-renewal").click());
    expect(bodies).toEqual([
      { reason: "bereavement", email: true },
      { reason: "member_asked", email: false },
    ]);
  });

  it("stays open with the error when Stripe refuses, and the record is not reloaded", async () => {
    const { AUTO_RENEWAL_OFF_REFUSED } = await import("../../src/lib/member-status");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: AUTO_RENEWAL_OFF_REFUSED }), { status: 502 }));
    const onDone = vi.fn();
    await opened(onDone);
    await act(async () => radio("The member asked us").click());
    await act(async () => button("Turn off auto-renewal").click());
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(AUTO_RENEWAL_OFF_REFUSED);
    expect(onDone).not.toHaveBeenCalled();
    expect(button("Turn off auto-renewal").disabled, "it can be tried again").toBe(false);
  });

  // 🛑 ONE DATE. The dialog and the email give the record's Paid to, the last
  // day paid for, never the instant the period ends. A period ending at London
  // midnight is the hard case: in BST that instant is 23:00 UTC the day before,
  // and the record reads `current_period_end` by its London day
  // (`renewalDayKey`), as the member's own pages do.
  describe("one date: the record's Paid to, for a period ending at London midnight", () => {
    const cases = [
      { clocks: "BST", periodEnd: new Date("2027-05-05T23:00:00Z"), paidTo: "Wed 5 May 2027", email: "5 May 2027" },
      { clocks: "GMT", periodEnd: new Date("2027-01-15T00:00:00Z"), paidTo: "Thu 14 Jan 2027", email: "14 January 2027" },
    ];
    for (const c of cases) {
      it(`gives the record's day in the dialog and the email, in ${c.clocks}`, async () => {
        // What getMemberForAdmin hands the record, and the record's Paid to.
        const renewalDate = renewalDayKey(c.periodEnd);
        const recordPaidTo = fullDayKey(paidToKey(renewalDate)!);
        expect(recordPaidTo).toBe(c.paidTo);

        await opened(() => {}, renewalDate);
        expect(dialogText()).toContain(`The membership runs to ${recordPaidTo}.`);

        // The email's {date}, as turnOffAutoRenewalForMember builds it from the
        // row's period end: the same day, in the email's words.
        expect(longDayKey(lastDayPaidKey(c.periodEnd))).toBe(c.email);
      });
    }

    it("says no date where the record has none", async () => {
      await opened(() => {}, "");
      expect(dialogText()).toContain("Their card won’t be charged again.");
      expect(dialogText()).not.toContain("runs to");
    });
  });
});

// The record's day for a period end is the London day it falls on. Explicit
// instants, because vitest runs in the Mac's own zone, which is London.
describe("renewalDayKey and lastDayPaidKey: a period end's London day", () => {
  const cases = [
    { at: "2027-05-05T23:00:00Z", renews: "2027-05-06", paidTo: "2027-05-05", why: "London midnight in BST" },
    { at: "2027-01-15T00:00:00Z", renews: "2027-01-15", paidTo: "2027-01-14", why: "London midnight in GMT" },
    { at: "2027-05-06T00:00:00Z", renews: "2027-05-06", paidTo: "2027-05-05", why: "a typed day in BST, written as UTC midnight" },
  ];
  for (const c of cases) {
    it(`reads ${c.at} (${c.why}) as ${c.renews}, paid to ${c.paidTo}`, () => {
      expect(renewalDayKey(new Date(c.at))).toBe(c.renews);
      expect(paidToKey(renewalDayKey(new Date(c.at)))).toBe(c.paidTo);
      expect(lastDayPaidKey(new Date(c.at))).toBe(c.paidTo);
    });
  }
});

describe("memberSince: the glance panel's Member since", () => {
  it("is the year alone under a year, never \"0 years\"", () => {
    expect(memberSince("06 May 2026", 0)).toBe("2026");
    expect(memberSince("06 May 2026", null)).toBe("2026");
  });

  it("states the years actually held (gaps left out), one year singular", () => {
    expect(memberSince("18 Oct 2025", 1)).toBe("2025, 1 year");
    expect(memberSince("01 Mar 2019", 3), "since the first join, years actually held").toBe("2019, 3 years");
  });
});

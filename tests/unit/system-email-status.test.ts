import { describe, expect, it } from "vitest";

import { SYSTEM_EMAIL_KEYS, UKCP_LIST_ORDER } from "../../src/lib/system-email-templates.js";
import { systemEmailSendStatus, type SystemEmailFacts } from "../../src/lib/system-email-status.js";

const FREE_YEAR_KEYS = ["membership-verify-email", "membership-application-review", "membership-application-declined", "membership-first-year-ending", "membership-first-year-ending-student"];
const none: SystemEmailFacts = { freeYearOffered: false, freeYearRunning: false, ukcpRenewals: "on", ukcpTesters: 0 };

describe("systemEmailSendStatus", () => {
  it("names a real key for every email it gates", () => {
    for (const k of FREE_YEAR_KEYS) expect(SYSTEM_EMAIL_KEYS as readonly string[]).toContain(k);
  });

  it("holds every free-year email off while no tier offers one", () => {
    for (const k of FREE_YEAR_KEYS) {
      const s = systemEmailSendStatus(k, none);
      expect(s.sends, k).toBe(false);
      if (!s.sends) expect(s.where.href).toBe("/admin/membership-tiers");
    }
  });

  it("sends them all once a tier offers a free first year", () => {
    for (const k of FREE_YEAR_KEYS) expect(systemEmailSendStatus(k, { ...none, freeYearOffered: true }).sends, k).toBe(true);
  });

  it("keeps the reminders for a free year already granted, not the application emails", () => {
    const running = { ...none, freeYearRunning: true };
    expect(systemEmailSendStatus("membership-first-year-ending", running).sends).toBe(true);
    expect(systemEmailSendStatus("membership-first-year-ending-student", running).sends).toBe(true);
    expect(systemEmailSendStatus("membership-verify-email", running).sends).toBe(false);
  });

  it("marks every UKCP email Testers only, with the count, while the switch says so", () => {
    for (const k of UKCP_LIST_ORDER) {
      expect(systemEmailSendStatus(k, none), k).toEqual({ sends: true });
      const s = systemEmailSendStatus(k, { ...none, ukcpRenewals: "testers", ukcpTesters: 3 });
      expect(s.sends && s.testers?.count, k).toBe(3);
      expect(emailState(s, { month: 0, year: 0, held: 0, last: null }), k).toBe("testers");
    }
    expect(testersLabel(1)).toBe("Testers only · 1 person");
    expect(testersLabel(3)).toBe("Testers only · 3 people");
  });

  it("says nothing about an email with no condition", () => {
    expect(systemEmailSendStatus("password-reset", none)).toEqual({ sends: true });
  });
});

import { EMAIL_STATE_LABEL, emailState, optOutLabel, testersLabel, SENT_BY_LABEL, systemEmailSentBy, usageLine } from "../../src/lib/system-email-status.js";

describe("what triggers each email", () => {
  it("names the trigger of the ones that are easy to get wrong", () => {
    expect(SENT_BY_LABEL[systemEmailSentBy("purchase-receipt")]).toBe("Sent on user action");
    // Sent by a member's act AND by staff doing the same for them.
    for (const key of ["password-reset", "membership-welcome", "waiting-list-place"]) expect(SENT_BY_LABEL[systemEmailSentBy(key)]).toBe("Sent on user or staff action");
    expect(SENT_BY_LABEL[systemEmailSentBy("membership-application-declined")]).toBe("Sent by staff");
    expect(SENT_BY_LABEL[systemEmailSentBy("event-feedback")]).toBe("Sent on dates staff set");
    expect(SENT_BY_LABEL[systemEmailSentBy("membership-lapsed")]).toBe("Sent on a schedule");
    expect(SENT_BY_LABEL[systemEmailSentBy("payment-failed")]).toBe("Sent on a renewal payment");
    expect(SENT_BY_LABEL[systemEmailSentBy("api-key-alert")]).toBe("Sent when Harbour spots a problem");
    expect(SENT_BY_LABEL[systemEmailSentBy("member-welcome")]).toBe("Sent once, at the move to Harbour");
  });
  it("gives no two kinds the same words", () => {
    const words = Object.values(SENT_BY_LABEL);
    expect(new Set(words).size).toBe(words.length);
  });
});

describe("the status a list row and the edit screen show", () => {
  const off = { sends: false as const, why: "x", where: { label: "y", href: "/z" } };
  const none = { month: 0, year: 0, held: 0, last: null };
  it("calls a free-year email Not sending while no tier offers one, whatever it sent before", () => {
    const s = systemEmailSendStatus("membership-verify-email", { freeYearOffered: false, freeYearRunning: false, ukcpRenewals: "on", ukcpTesters: 0 });
    expect(EMAIL_STATE_LABEL[emailState(s, { month: 3, year: 9, held: 0, last: "2026-11-01T00:00:00Z" })]).toBe("Not sending");
    expect(emailState(off, none)).toBe("off");
  });
  it("calls an email that can send but has nothing counted Never sent", () => {
    expect(EMAIL_STATE_LABEL[emailState({ sends: true }, none)]).toBe("Never sent");
    expect(emailState({ sends: true }, { month: 0, year: 0, held: 0, last: "2025-03-04T12:00:00Z" })).toBe("sending");
  });
  it("words the count", () => {
    expect(usageLine({ month: 6, year: 40, held: 0, last: "2026-12-01T00:00:00Z" })).toBe("Sent 6 in the last 30 days");
    expect(usageLine({ month: 0, year: 2, held: 0, last: "2026-06-01T00:00:00Z" })).toBe("Sent 2 in the last year");
    expect(usageLine(none)).toBeNull();
  });
  it("names the preference an opt-out is", () => {
    expect(optOutLabel({ category: "journal", label: "Journal" })).toBe("Opt-out: Journal");
    expect(optOutLabel(null)).toBeNull();
  });
});

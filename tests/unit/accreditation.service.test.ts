import { describe, expect, it } from "vitest";

import {
  addOwnCpdEntry,
  addOwnSupervision,
  CLIENT_SUPERVISION_HOURS_FLOOR,
  CLIENT_SUPERVISION_HOURS_MIN,
  clientSupervisionHours,
  CPD_MIN_FIVE_YEAR,
  currentRegistrationYear,
  deleteOwnCpdEntry,
  getCpdEvidenceFile,
  getOwnAccreditation,
  isCycleFinished,
  canRenewOwnUkcpRegistration,
  isStartableRegistrationYear,
  startableRegistrationYears,
  removeOwnCpdEvidence,
  startRegistrationFeePayment,
  startOwnAccreditation,
  submissionChecklist,
  submittableRegistrationYear,
  submitOwnAccreditation,
  updateOwnAccreditation,
  uploadOwnCpdEvidence,
} from "../../src/services/accreditation.js";

// The 1 Jun – 31 May cycle: `year` is the ending May. Jun–Dec belong to next
// May's cycle, Jan–May to the current one. Pure date logic, no DB.
describe("currentRegistrationYear", () => {
  it("maps June onward to next May's cycle", () => {
    expect(currentRegistrationYear("june", new Date("2026-06-01T12:00:00Z"))).toBe(2027);
    expect(currentRegistrationYear("june", new Date("2026-12-31T12:00:00Z"))).toBe(2027);
  });
  it("maps January–May to the current May's cycle", () => {
    expect(currentRegistrationYear("june", new Date("2026-01-01T12:00:00Z"))).toBe(2026);
    expect(currentRegistrationYear("june", new Date("2026-05-31T12:00:00Z"))).toBe(2026);
  });
});

// You renew for the cycle just gone, not the one you're living in: the in-
// progress cycle can be prepared early but only submitted once it ends.
describe("submittableRegistrationYear", () => {
  it("is one behind the current (in-progress) cycle", () => {
    // 15 Jun 2026: in-progress cycle is 2027; you submit for the finished 2026.
    expect(submittableRegistrationYear("june", new Date("2026-06-15T12:00:00Z"))).toBe(2026);
    // 15 Mar 2026: in-progress cycle is 2026; you submit for the finished 2025.
    expect(submittableRegistrationYear("june", new Date("2026-03-15T12:00:00Z"))).toBe(2025);
  });
});

// A cycle (1 Jun (year-1) – 31 May year) is finished once 1 Jun `year` arrives.
describe("isCycleFinished", () => {
  it("is true on/after 1 June of the ending year, false before", () => {
    expect(isCycleFinished(2026, "june", new Date("2026-05-31T23:59:00+01:00"))).toBe(false);
    expect(isCycleFinished(2026, "june", new Date("2026-06-01T00:00:00+01:00"))).toBe(true);
    // The in-progress 2027 cycle hasn't finished mid-June 2026.
    expect(isCycleFinished(2027, "june", new Date("2026-06-15T12:00:00Z"))).toBe(false);
    // Long-past cycles stay finished (late submission is allowed, never blocked).
    expect(isCycleFinished(2024, "june", new Date("2026-06-15T12:00:00Z"))).toBe(true);
  });
});

// The approval checklist derives each required item's status from the view.
describe("submissionChecklist", () => {
  const base = {
    insurance: { provider: "Howden", policyNo: "P1", expiry: "2027-01-01", evidenceFile: { name: "cert.pdf", url: "/u" } },
    clientHours: { privateClient: 200, privateSupervisionProvided: 0, privateSupervisionPeer: 0, institutionName: null, institutionRole: null, institutionalClient: 0 },
    cpd: [
      { id: "a", type: 1, category: "A" as const, label: "x", date: null, hours: 20, description: null, evidence: null, evidenceFile: { name: "c.pdf", url: "/u", mime: "application/pdf" }, eventSourced: false },
      { id: "b", type: 5, category: "B" as const, label: "y", date: null, hours: 10, description: null, evidence: null, evidenceFile: null, eventSourced: false },
    ],
    cpdTotals: { categoryA: 20, categoryB: 10, combined: 30, minAnnual: 25, meetsAnnual: true, fiveYear: 30, minFiveYear: 250, fiveYearCycles: 1 },
    supervision: [{ id: "s", setting: "private", settingLabel: "Private", supervisorName: "Dr X", supervisorEmail: null, supervisorPhone: null, fromDate: null, toDate: null, totalHours: 20, frequency: "monthly", frequencyLabel: "Monthly", confirmed: true, confirmedAt: "2026-05-20T10:00:00.000Z", hasToken: false, confirmedVia: "reply" as const, confirmationFile: null }],
    declarationSignedAt: "2026-06-01T00:00:00.000Z",
    fee: { amountPennies: 5500, paid: true, paidAt: "2026-06-01" },
  };
  it("marks insurance / CPD / declarations / fee / supervision met when complete", () => {
    const c = submissionChecklist(base);
    const by = Object.fromEntries(c.map((i) => [i.key, i.status]));
    expect(by.insurance).toBe("met");
    expect(by["cpd-hours"]).toBe("met");
    expect(by.supervision).toBe("met");
    expect(by.declarations).toBe("met");
    expect(by.fee).toBe("met");
  });
  it("flags CPD evidence unmet when under 25 evidenced hours", () => {
    // Only 20h has an attached file (entry b's 10h is unevidenced).
    const c = submissionChecklist(base);
    expect(c.find((i) => i.key === "cpd-evidence")?.status).toBe("unmet");
  });
  it("flags supervision unmet when an arrangement is unconfirmed", () => {
    const c = submissionChecklist({ ...base, supervision: [{ ...base.supervision[0]!, confirmed: false }] });
    expect(c.find((i) => i.key === "supervision")?.status).toBe("unmet");
  });

  // The hours minimums (docs/cpd-requirements.md §2): one measure, client plus
  // supervision hours, for both. The thresholds are the exported constants, not
  // figures typed here: a test that hard-codes them would still pass if the rule
  // and the constant parted company.
  describe("client and supervision hours", () => {
    const h = (privateClient: number, more: Partial<{ institutionalClient: number; privateSupervisionProvided: number; privateSupervisionPeer: number }> = {}) => ({
      ...base.clientHours,
      privateClient,
      institutionalClient: 0,
      privateSupervisionProvided: 0,
      privateSupervisionPeer: 0,
      ...more,
    });
    const at = (...args: Parameters<typeof h>) => submissionChecklist({ ...base, clientHours: h(...args) }).find((i) => i.key === "client-hours")!;

    it("are the settled figures: 50 blocks, 160 warns", () => {
      expect(CLIENT_SUPERVISION_HOURS_FLOOR).toBe(50);
      expect(CLIENT_SUPERVISION_HOURS_MIN).toBe(160);
    });

    it("sum every figure on the Hours step, and nothing from a supervisor's block", () => {
      expect(clientSupervisionHours(h(100, { institutionalClient: 30, privateSupervisionProvided: 20, privateSupervisionPeer: 10.5 }))).toBe(160.5);
      // base.supervision lists a supervisor with 20 hours; the checklist ignores it.
      expect(at(150).detail).toBe(`150h of ${CLIENT_SUPERVISION_HOURS_MIN}h`);
    });

    it("are unmet one hour below the Society's minimum, met at it and above", () => {
      expect(at(CLIENT_SUPERVISION_HOURS_MIN - 1).status).toBe("unmet");
      expect(at(CLIENT_SUPERVISION_HOURS_MIN).status).toBe("met");
      expect(at(CLIENT_SUPERVISION_HOURS_MIN + 1).status).toBe("met");
    });

    it("count supervision provided and peer or group supervision towards the same total", () => {
      expect(at(100, { privateSupervisionProvided: 40, privateSupervisionPeer: 19 }).status).toBe("unmet");
      expect(at(100, { privateSupervisionProvided: 40, privateSupervisionPeer: 20 }).status).toBe("met");
      expect(at(100, { institutionalClient: 60 }).status).toBe("met");
    });

    it("show the figure against the minimum either way", () => {
      expect(at(38).detail).toBe(`38h of ${CLIENT_SUPERVISION_HOURS_MIN}h`);
      expect(at(0).detail).toBe(`0h of ${CLIENT_SUPERVISION_HOURS_MIN}h`);
      expect(at(200).detail).toBe(`200h of ${CLIENT_SUPERVISION_HOURS_MIN}h`);
    });
  });

  // The rolling total UKCP reaccredits on every five years.
  describe("CPD over the rolling five years", () => {
    const at = (fiveYear: number, fiveYearCycles: number) =>
      submissionChecklist({ ...base, cpdTotals: { ...base.cpdTotals, fiveYear, fiveYearCycles } }).find((i) => i.key === "cpd-five-year")!;

    it("is unmet below the five-year minimum once five cycles are on record", () => {
      expect(CPD_MIN_FIVE_YEAR).toBe(250);
      expect(at(CPD_MIN_FIVE_YEAR - 1, 5).status).toBe("unmet");
      expect(at(CPD_MIN_FIVE_YEAR, 5).status).toBe("met");
      expect(at(CPD_MIN_FIVE_YEAR + 1, 5).status).toBe("met");
      expect(at(180, 5).detail).toBe(`180h of ${CPD_MIN_FIVE_YEAR}h`);
    });

    it("does not fail a member with fewer than five cycles, and says how many", () => {
      expect(at(60, 2).status).toBe("met");
      expect(at(60, 2).detail).toBe(`60h of ${CPD_MIN_FIVE_YEAR}h · 2 of 5 cycles on record`);
    });
  });
});

// Member self-service is ownership-gated: a signed-out actor (or a stub with no
// member id) is turned away before any DB access — same contract as account.ts.
describe("accreditation self-service — guards (no DB reached)", () => {
  const NIL = "00000000-0000-0000-0000-000000000000";
  it("reads return null without a member id", async () => {
    await expect(getOwnAccreditation(null)).resolves.toBeNull();
    await expect(getOwnAccreditation({ role: "member" })).resolves.toBeNull();
  });
  it("a signed-out actor may never renew a UKCP registration", async () => {
    await expect(canRenewOwnUkcpRegistration(null)).resolves.toBe(false);
    await expect(canRenewOwnUkcpRegistration({ role: "member" })).resolves.toBe(false);
  });
  it("writes return null without a member id", async () => {
    await expect(startOwnAccreditation(null)).resolves.toBeNull();
    await expect(updateOwnAccreditation(null, NIL, { insuranceProvider: "X" })).resolves.toBeNull();
    await expect(addOwnCpdEntry(null, NIL, { activityType: 1, hours: 5, description: null, evidence: null })).resolves.toBeNull();
    await expect(deleteOwnCpdEntry(null, NIL, NIL)).resolves.toBeNull();
    await expect(addOwnSupervision(null, NIL, { setting: "private", supervisorName: "Y", supervisorEmail: null, supervisorPhone: null, fromDate: null, toDate: null, totalHours: 1, frequency: "monthly" })).resolves.toBeNull();
    await expect(submitOwnAccreditation(null, NIL, { successUrl: "/s", cancelUrl: "/c" })).resolves.toBeNull();
    await expect(removeOwnCpdEvidence(null, NIL, NIL)).resolves.toBe(false);
    await expect(getCpdEvidenceFile(null, NIL)).resolves.toBeNull();
    await expect(uploadOwnCpdEvidence(null, NIL, NIL, new Uint8Array([1]), "application/pdf", "x.pdf")).resolves.toEqual({ ok: false, reason: "not_found" });
    await expect(startRegistrationFeePayment(null, NIL, { successUrl: "/s", cancelUrl: "/c" })).resolves.toEqual({ ok: false, reason: "not_found" });
  });
});

describe("which years a renewal may be STARTED for", () => {
  // Harbour goes live mid-cycle, so the first renewal anybody can file is
  // 1 Jun 2025 – 31 May 2026. Taken at face value, `?year=2014` would offer
  // "Start your 1 Jun 2013 – 31 May 2014 renewal" and create it, a cycle that
  // ended long before there was a platform to record it on. Two years, and only
  // two: the one just finished and the one in progress.
  //
  // Dates are pinned rather than derived from `new Date()`, so this says what the
  // rule IS instead of agreeing with whatever the code computes today.
  const on = (iso: string) => new Date(`${iso}T12:00:00Z`);

  it("is the finished cycle and the one in progress, either side of 1 June", () => {
    // Cut-over summer: the 2025–26 cycle has ended, 2026–27 is running.
    expect(startableRegistrationYears("june", on("2026-08-19"))).toEqual([2026, 2027]);
    // May, before the roll: 2025–26 is still running, 2024–25 is the finished one.
    expect(startableRegistrationYears("june", on("2026-05-31"))).toEqual([2025, 2026]);
    // The next day it rolls.
    expect(startableRegistrationYears("june", on("2026-06-01"))).toEqual([2026, 2027]);
  });

  it("refuses a cycle that ended before the platform existed", () => {
    for (const y of [2013, 2014, 1999, 2025]) {
      expect(isStartableRegistrationYear(y, "june", on("2026-08-19")), `year ${y}`).toBe(false);
    }
  });

  it("refuses a cycle that hasn't begun", () => {
    expect(isStartableRegistrationYear(2028, "june", on("2026-08-19"))).toBe(false);
    expect(isStartableRegistrationYear(2030, "june", on("2026-08-19"))).toBe(false);
  });

  it("moves with the calendar rather than being pinned to cut-over", () => {
    // Nothing to do each June: four years on, it has followed by itself.
    expect(startableRegistrationYears("june", on("2030-09-01"))).toEqual([2030, 2031]);
  });

  it("lines up with the submit gate, so you can always submit what you started", () => {
    const now = on("2026-08-19");
    const [finished, inProgress] = startableRegistrationYears("june", now);
    expect(isCycleFinished(finished!, "june", now)).toBe(true);   // submittable straight away
    expect(isCycleFinished(inProgress!, "june", now)).toBe(false); // prepare now, submit at the end
  });
});

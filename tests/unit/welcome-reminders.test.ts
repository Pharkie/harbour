import { describe, expect, it } from "vitest";

import { welcomeReminderDue, WELCOME_REMINDERS_FROM_DAY } from "../../src/lib/welcome-reminders.js";

const at = (iso: string) => new Date(iso);
const due = (welcomed: string, now: string, sentStages: number[] = [], last = welcomed) =>
  welcomeReminderDue({ welcomedAt: at(welcomed), sentStages, lastSentAt: at(last), now: at(now) });

describe("when a welcome reminder is due", () => {
  it("counts London days across the spring clock change", () => {
    // Welcomed 23:30 GMT on 20 March; the clocks go forward on 28 March 2027.
    expect(due("2027-03-20T23:30:00Z", "2027-04-02T22:30:00Z")).toBeNull(); // 23:30 London, day 13
    expect(due("2027-03-20T23:30:00Z", "2027-04-02T23:05:00Z")).toBe(1); // 00:05 London, day 14
  });

  it("comes at 2, 4 and 8 weeks and then stops", () => {
    const w = "2027-02-01T10:00:00Z";
    expect(due(w, "2027-02-14T10:00:00Z")).toBeNull();
    expect(due(w, "2027-02-15T10:00:00Z")).toBe(1);
    expect(due(w, "2027-03-01T10:00:00Z", [1], "2027-02-15T10:00:00Z")).toBe(2);
    expect(due(w, "2027-03-29T10:00:00Z", [1, 2], "2027-03-01T10:00:00Z")).toBe(3);
    expect(due(w, "2027-04-20T10:00:00Z", [1, 2, 3], "2027-03-29T10:00:00Z")).toBeNull();
  });

  it("sends one email, not two, after a missed stage, and none much later", () => {
    const w = "2027-02-01T10:00:00Z";
    expect(due(w, "2027-03-02T10:00:00Z")).toBe(2);
    expect(due(w, "2027-03-03T10:00:00Z", [2], "2027-03-02T10:00:00Z")).toBeNull();
    expect(due(w, "2027-05-01T10:00:00Z")).toBeNull();
  });

  it("leaves a week between emails", () => {
    const w = "2027-02-01T10:00:00Z";
    expect(due(w, "2027-03-01T10:00:00Z", [1], "2027-02-26T10:00:00Z")).toBeNull();
  });

  it("never writes to somebody welcomed before reminders existed", () => {
    expect(due("2026-11-21T10:00:00Z", "2026-12-12T10:00:00Z")).toBeNull();
    expect(due(`${WELCOME_REMINDERS_FROM_DAY}T10:00:00Z`, "2027-01-15T10:00:00Z")).toBe(1);
  });
});

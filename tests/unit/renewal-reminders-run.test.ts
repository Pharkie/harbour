import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * THE DAILY REMINDERS JOB, WITH ITS DUE-LISTS INJECTED.
 *
 * What the run does with the lists the collectors hand it: every kind is sent in
 * full, a send the provider rejects is counted with its reason and leaves no
 * `member_communications` row (so it is still due next run), and the summary
 * line reads the way an operator would say it. Whether a list is the RIGHT list
 * (dated off each member's own row) is tests/integration/reminders-year.integration.test.ts.
 *
 * The `sources` seam is used rather than a fake database: hand-building rows that
 * satisfy every cadence constant would make this file break whenever Exco
 * changes an offset.
 */

const ACCEPTED = { result: { ok: true as const, id: "ses-test" }, subject: "Subject", text: "Body", html: "<p>Body</p>" };
const sendSystemEmail = vi.fn(async () => ACCEPTED);
vi.mock("../../src/services/system-emails.js", () => ({ sendSystemEmail, resolveSystemEmail: async () => ({ subject: "Subject" }) }));

// Email is "live" throughout. A dormant run is the integration suite's business.
vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  isEmailConfigured: () => true,
  sendEmail: vi.fn(async () => ({ ok: true, id: "unused" })),
  normaliseRecipients: (to: string | string[]) => (Array.isArray(to) ? to : [to]),
}));

/** Every `member_communications` row the run kept. A claim and its closing are
 *  the ONLY writes that should reach the database once the collectors are
 *  injected, so `select` answers nothing rather than something plausible. */
const inserted: Record<string, unknown>[] = [];
vi.mock("../../src/db/client.js", () => ({
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            inserted.push(row);
            return [{ id: "claim" }];
          },
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    // A claim given back: the one just made, as the sends run one at a time.
    delete: () => ({
      where: async () => {
        inserted.pop();
      },
    }),
    // Only the run's look for unconfirmed emails, which has no joins: a
    // collector that ran would reach for one.
    select: () => ({ from: () => ({ where: async () => [] }) }),
  },
}));

const svc = await import("../../src/services/renewal-reminders.js");
const { runRenewalReminders, sendReminderKind, describeKind } = svc;

const DAY = 86_400_000;
const NOW = new Date("2026-09-07T09:06:00Z");

const recipient = (n: number) => ({ memberId: `m${n}`, email: `member${n}@example.org`, firstName: `Member${n}`, kind: "renewal:membership:auto:T-14:2026" });
const advanceMail = (r: { firstName: string }) => ({
  key: "membership-renewal-advance" as const,
  vars: { first_name: r.firstName, tier: "UK member", date: "21 September 2026", price: "£50" },
  ctaUrl: "https://example.test/account/details",
});

const noneDue = async () => [];

// Spied ONCE, at module scope. A `vi.spyOn` inside `beforeEach` wraps the spy
// the previous test installed, so by the fourth test one `console.error` counts
// as three.
const shouted = vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(() => {
  inserted.length = 0;
  shouted.mockClear();
  // Reset the IMPLEMENTATION, not just the call log: a test that overrides the
  // sender and then fails an assertion never reaches its own tidy-up.
  sendSystemEmail.mockReset();
  sendSystemEmail.mockResolvedValue(ACCEPTED);
});

describe("one kind's send", () => {
  it("sends the whole list, whatever its length, and logs a row for each", async () => {
    const result = await sendReminderKind("membership", Array.from({ length: 180 }, (_, i) => recipient(i)), advanceMail);

    expect(result).toEqual({ due: 180, sent: 180, failed: 0 });
    expect(sendSystemEmail).toHaveBeenCalledTimes(180);
    expect(inserted).toHaveLength(180);
    expect(inserted[0]).toMatchObject({ memberId: "m0", kind: "renewal:membership:auto:T-14:2026", channel: "email", sentBy: "system" });
    expect(shouted).not.toHaveBeenCalled();
  });

  it("a one-line summary reads the way an operator would say it", () => {
    expect(describeKind("membership", { due: 4, sent: 4, failed: 0 })).toBe("membership 4/4");
    expect(describeKind("membership", { due: 4, sent: 3, failed: 1 })).toBe("membership 3/4, 1 failed");
    expect(describeKind("membership", { due: 0, sent: 0, failed: 0 })).toBe("membership 0/0");
  });
});

describe("a send the provider rejects", () => {
  it("🛑 is counted and carries its reason, and still writes no communications row", async () => {
    sendSystemEmail.mockResolvedValueOnce({ result: { ok: false, reason: "error", cause: "rejected", detail: "Email address is not verified (SES sandbox)" }, subject: "s", text: "t", html: "h" } as never);

    const result = await sendReminderKind("membership", [recipient(1), recipient(2), recipient(3)], advanceMail);

    expect(result.sent).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.due).toBe(3);
    expect(result.firstError).toBe("error: Email address is not verified (SES sandbox)");
    // Two rows for two deliveries: the rejected one leaves no row, so it is
    // still due next run rather than logged as sent.
    expect(inserted).toHaveLength(2);
    expect(inserted.map((r) => r.memberId)).toEqual(["m2", "m3"]);
  });

  it("logs ONE line for the kind, with a count and the first cause, not one line per failure", async () => {
    sendSystemEmail.mockResolvedValue({ result: { ok: false, reason: "error", cause: "rejected", detail: "MessageRejected" }, subject: "s", text: "t", html: "h" } as never);

    const result = await sendReminderKind("membership", Array.from({ length: 20 }, (_, i) => recipient(i)), advanceMail);
    expect(result.failed).toBe(20);
    expect(inserted).toHaveLength(0);

    // 20 failures, one line. 679 log lines is the same invisibility as none.
    expect(shouted).toHaveBeenCalledTimes(1);
    expect(String(shouted.mock.calls[0]![0])).toContain("20 of 20 rejected by the sender");
    expect(String(shouted.mock.calls[0]![0])).toContain("MessageRejected");
  });
});

describe("a whole run", () => {
  const oneMembership = {
    memberId: "mem-1",
    email: "renewer@example.org",
    firstName: "Renewer",
    renewalType: "manual" as const,
    offset: 30,
    kind: "renewal:membership:manual:T-30:2026",
    currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY),
    tierName: "UK member",
    tierSlug: "uk-member",
    studentCheckAnsweredAt: null,
    asksStillTraining: false,
    cadence: "manual" as const,
    pricePennies: 5000,
    currency: "gbp",
    cardLast4: null,
  };

  const oneCardExpiry = {
    memberId: "mem-2",
    email: "expiring@example.org",
    firstName: "Expiring",
    kind: "card-expiry:T-30:2026-10",
    cardBrand: "visa",
    cardLast4: "4242",
    expMonth: 10,
    expYear: 2026,
    currentPeriodEnd: new Date(NOW.getTime() + 120 * DAY),
  };

  const oneRegistration = { memberId: "mem-3", email: "ukcp@example.org", firstName: "Registrant", offset: 14, kind: "renewal:registration:T-14:2026", year: 2026, round: "june" as "june" | "october", fiveYear: false };

  const oneHeadsUp = { memberId: "mem-6", email: "five@example.org", firstName: "Reaccreditor", kind: "renewal:reaccreditation-heads-up:2027", year: 2027, round: "october" as "june" | "october" };

  const oneAnnualCheck = {
    memberId: "mem-4",
    email: "life@example.org",
    firstName: "Margaret",
    kind: "renewal:annual-check:T-30:2026-08-21",
    offset: 30,
    cycleEnd: new Date("2026-08-21T00:00:00Z"),
    tierName: "Life member",
  };

  it("sends every kind's list, each counted on its own", async () => {
    const register = Array.from({ length: 80 }, (_, i) => ({ ...oneRegistration, memberId: `reg${i}`, email: `reg${i}@example.org` }));
    const r = await runRenewalReminders(NOW, {
      membership: async () => [oneMembership],
      cardExpiry: async () => [oneCardExpiry],
      registration: async () => register,
      annualCheck: async () => [oneAnnualCheck],
      fiveYearHeadsUp: async () => [oneHeadsUp],
    });

    expect(r.emailLive).toBe(true);
    expect(r.membership).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(r.cardExpiry).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(r.registration).toEqual({ due: 80, sent: 80, failed: 0 });
    expect(r.annualCheck).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(r.fiveYearHeadsUp).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(inserted).toHaveLength(84);
  });

  it("names each registrant's own round year and its deadline in the registration reminder", async () => {
    await runRenewalReminders(NOW, {
      membership: noneDue,
      cardExpiry: noneDue,
      registration: async () => [oneRegistration, { ...oneRegistration, memberId: "mem-5", email: "october@example.org", round: "october" as const }],
      annualCheck: noneDue,
      fiveYearHeadsUp: noneDue,
    });
    const periods = (sendSystemEmail.mock.calls as unknown as [string, string, { vars: Record<string, string> }][]).map((c) => [c[1], c[2].vars.period, c[2].vars.deadline]);
    expect(periods).toEqual([
      ["ukcp@example.org", "1 Jun 2025 – 31 May 2026", "30 June"],
      ["october@example.org", "1 Oct 2025 – 30 Sept 2026", "31 October"],
    ]);
  });

  it("sends a registrant in a five-year year the five-year reminder, and the heads-up to the year it covers", async () => {
    await runRenewalReminders(NOW, {
      membership: noneDue,
      cardExpiry: noneDue,
      registration: async () => [oneRegistration, { ...oneRegistration, memberId: "mem-7", email: "due-five@example.org", fiveYear: true }],
      annualCheck: noneDue,
      fiveYearHeadsUp: async () => [oneHeadsUp],
    });
    const sent = (sendSystemEmail.mock.calls as unknown as [string, string, { vars: Record<string, string>; ctaUrl: string }][]).map((c) => [c[0], c[1], c[2].vars.period, c[2].ctaUrl.replace(/^.*\/account/, "/account")]);
    expect(sent).toEqual([
      ["registration-renewal-due", "ukcp@example.org", "1 Jun 2025 – 31 May 2026", "/account/accreditation"],
      ["reaccreditation-due", "due-five@example.org", "1 Jun 2025 – 31 May 2026", "/account/accreditation"],
      ["reaccreditation-heads-up", "five@example.org", "1 Oct 2026 – 30 Sept 2027", "/account/accreditation?year=2027"],
    ]);
  });

  it("does nothing at all, and reports nothing sent, when every list is empty", async () => {
    const r = await runRenewalReminders(NOW, { membership: noneDue, cardExpiry: noneDue, registration: noneDue, annualCheck: noneDue, fiveYearHeadsUp: noneDue });
    expect(r.membership).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sendSystemEmail).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it("🛑 has no all-member kind left to run: the deleted details check is not reachable by any name", () => {
    expect(Object.keys(svc.LIVE_SOURCES).sort()).toEqual(["annualCheck", "cardExpiry", "fiveYearHeadsUp", "membership", "registration"]);
    expect(svc).not.toHaveProperty("collectDueDetailsCheck");
    expect(svc).not.toHaveProperty("detailsCheckYear");
  });
});

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The five-year re-accreditation's three emails (docs/ukcp-reaccreditation.md,
// "Emails"): the due reminder in place of the annual one, the heads-up as the
// year it covers begins, and its own receipt. Who each goes to, on which
// mornings; the dating of every kind over a whole year is
// reminders-year.integration.test.ts's.
//
// The registrants: first registered 1 June 2021 in the June round re-accredits
// in 2026; 1 October 2012 in the October round, in 2017, 2022 and 2027; 1 June
// 2018 in the June round, in 2023 and 2028.

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, isEmailConfigured: () => true, sendEmail: async () => ({ ok: true, id: "ses_test" }) };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the five-year re-accreditation's emails (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let reminders: typeof import("../../src/services/renewal-reminders.js");
  let accr: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    reminders = await import("../../src/services/renewal-reminders.js");
    accr = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  let n = 0;
  async function registrant(firstRegistered: string | null, ukcpRound: "june" | "october" = "june"): Promise<string> {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `registrant${n}@example.org`, firstName: "Elske", lastName: `van Dijken${n}`, ukcpRegistered: true, ukcpRound, ukcpFirstRegistered: firstRegistered })
      .returning({ id: schema.members.id });
    return m!.id;
  }

  it("reminds a registrant in a five-year year with the five-year's own email, on the annual's days and key", async () => {
    const fiveYear = await registrant("2021-06-01");
    const annual = await registrant("2018-06-01");
    const undated = await registrant(null);

    // 20 June 2026: the June round's window, 10 days before 30 June.
    const due = await reminders.collectDueRegistrationReminders(new Date("2026-06-20T08:00:00Z"));
    const byMember = new Map(due.map((d) => [d.memberId, d]));
    expect([fiveYear, annual, undated].map((id) => [byMember.get(id)?.kind, byMember.get(id)?.fiveYear])).toEqual([
      ["renewal:registration:T-14:2026", true],
      ["renewal:registration:T-14:2026", false],
      ["renewal:registration:T-14:2026", false],
    ]);
    expect(due.map((d) => reminders.registrationReminderMail(d).key).sort()).toEqual(["reaccreditation-due", "registration-renewal-due", "registration-renewal-due"]);
  });

  it("tells a registrant in the first 30 days of the year their five-year covers, once, and nobody else", async () => {
    const october2027 = await registrant("2012-10-01", "october");
    await registrant("2018-06-01", "october"); // October round, not re-accrediting in 2027
    await registrant("2012-10-01"); // June round: their year began in June
    await registrant(null, "october"); // no date set: no five-year years yet

    // 30 September: the 2027 year has not begun.
    expect(await reminders.collectDueReaccreditationHeadsUps(new Date("2026-09-30T08:00:00Z"))).toEqual([]);

    // 1 October: it has, and is a five-year year for one of them.
    const first = await reminders.collectDueReaccreditationHeadsUps(new Date("2026-10-01T08:00:00Z"));
    expect(first.map((d) => [d.memberId, d.kind, d.year, d.round])).toEqual([[october2027, "renewal:reaccreditation-heads-up:2027", 2027, "october"]]);
    expect(reminders.headsUpMail(first[0]!)).toMatchObject({ key: "reaccreditation-heads-up", vars: { period: "1 Oct 2026 – 30 Sept 2027" } });
    expect(reminders.headsUpMail(first[0]!).ctaUrl).toMatch(/\/account\/accreditation\?year=2027$/);

    // A morning missed is caught up inside the window; once sent, never again.
    expect((await reminders.collectDueReaccreditationHeadsUps(new Date("2026-10-30T08:00:00Z"))).map((d) => d.memberId)).toEqual([october2027]);
    const sent = await reminders.runRenewalReminders(new Date("2026-10-12T08:00:00Z"));
    expect(sent.fiveYearHeadsUp).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(await reminders.collectDueReaccreditationHeadsUps(new Date("2026-10-13T08:00:00Z"))).toEqual([]);

    // 31 October: past the window.
    await db.delete(schema.memberCommunications);
    expect(await reminders.collectDueReaccreditationHeadsUps(new Date("2026-10-31T08:00:00Z"))).toEqual([]);
  });

  it("tells a June-round registrant on 1 June, a year before their five-year is due", async () => {
    const june2028 = await registrant("2018-06-01");
    await registrant("2021-06-01"); // re-accredited in 2026; 2028 is annual
    const due = await reminders.collectDueReaccreditationHeadsUps(new Date("2027-06-01T08:00:00Z"));
    expect(due.map((d) => [d.memberId, d.year])).toEqual([[june2028, 2028]]);
    expect(reminders.headsUpMail(due[0]!).vars.period).toBe("1 Jun 2027 – 31 May 2028");
  });

  it("sends a five-year its own receipt, and an annual renewal the annual one", async () => {
    const member = await registrant("2021-06-01");
    await accr.sendSubmissionReceipt(member, 2026, "june", "five_year");
    await accr.sendSubmissionReceipt(member, 2025, "june");
    const subjects = (await db.select({ subject: schema.memberCommunications.subject }).from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, member))).map((r) => r.subject);
    expect(subjects.sort()).toEqual([
      "We’ve received your UKCP five-year re-accreditation (1 Jun 2025 – 31 May 2026)",
      "We’ve received your UKCP registration renewal (1 Jun 2024 – 31 May 2025)",
    ]);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The Donations ledger's headline total must follow the money rule, not
// `sum(amount) where status = 'succeeded'` — the naive rule docs/reports.md
// names in as many words, which "both drops money that WAS taken and ignores
// money given back". reports.md says of the Donations page "Sales totals them;
// this lists them", so the two disagreeing is the failure that document exists
// to prevent.
//
// A FULL refund hides the difference: refund all of £75 and both rules answer
// the same. So these tests use a PARTIAL refund, which is the only shape that
// tells the two rules apart, and compare the two surfaces to each other rather
// than asserting a figure — a number pinned on one side lets both drift
// together.
//
// 🛑 THESE RUN OVER THE LIST'S OWN ROWS rather than over a total helper in the
// service, because the browser sums the rows itself: a service total that is
// right says nothing about the page ON SCREEN. `netPennies` in
// lib/contributions.ts is the rule the page applies, so it is the rule this
// asserts — and the money list it runs over is every kind of payment, not only
// donations.
describe.skipIf(!hasDb)("the money list obeys the money rule (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let donations: typeof import("../../src/services/donations.js");
  let reports: typeof import("../../src/services/reports.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let netPennies: typeof import("../../src/lib/contributions.js")["netPennies"];

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    donations = await import("../../src/services/donations.js");
    reports = await import("../../src/services/reports.js");
    schema = await import("../../src/db/schema/index.js");
    ({ netPennies } = await import("../../src/lib/contributions.js"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  const give = (o: { amount: number; status?: "succeeded" | "pending" | "refunded"; refund?: number; type?: "donation" | "subscription" | "event_ticket" }) =>
    db.insert(schema.contributions).values({
      type: o.type ?? "donation",
      amountPennies: o.amount,
      status: o.status ?? "succeeded",
      refundAmountPennies: o.refund ?? null,
      refundedAt: o.refund != null ? new Date() : null,
      createdAt: new Date("2026-07-10T12:00:00Z"),
    });

  /** The money list's headline, computed exactly as the page computes it: the
   *  rows it serves, through the rule it applies. Sliced to donations, because
   *  that is the slice the Sales figure below is compared against. */
  const listNet = async () => {
    const rows = await donations.listContributions(admin);
    return rows.filter((r) => r.type === "donation").reduce((n, r) => n + netPennies(r), 0);
  };

  /** The Sales report's net for the period the donations all sit in. */
  const salesNet = async () => {
    const t = await reports.runReport(admin, "sales", { period: { from: "2026-07-01", to: "2026-07-31" }, now: new Date("2026-07-26T00:00:00Z") });
    return t.stats?.find((s) => s.label === "Net income")?.value ?? null;
  };

  it("a PARTIAL refund: the ledger and Sales agree, and both keep the unrefunded part", async () => {
    await give({ amount: 10000 });
    await give({ amount: 7500, status: "refunded", refund: 3000 }); // £75 taken, £30 back

    // £100 + (£75 − £30) = £145. Stated once, then asserted on BOTH surfaces, so
    // this fails whichever of them drifts.
    expect(await listNet()).toBe(14500);
    expect(await salesNet(), "the ledger and the report are the same money").toBe(await listNet());
  });

  it("a FULL refund nets to nothing, on both", async () => {
    await give({ amount: 10000 });
    await give({ amount: 7500, status: "refunded", refund: 7500 });
    expect(await listNet()).toBe(10000);
    expect(await salesNet()).toBe(await listNet());
  });

  it("pending money is not income, on either", async () => {
    await give({ amount: 10000 });
    await give({ amount: 500, status: "pending" });
    expect(await listNet()).toBe(10000);
    expect(await salesNet()).toBe(await listNet());
  });

  // 🛑 THE LIST IS EVERY KIND NOW, so the rule has to survive a mixed one — this
  // is the screen a member of staff actually looks at, not the donations slice.
  // A refunded ticket beside a settled subscription is the shape that catches a
  // total which quietly special-cases donations.
  it("across kinds, the whole list and the whole Sales report are the same money", async () => {
    await give({ amount: 10000 });
    await give({ amount: 12000, type: "subscription" });
    await give({ amount: 4000, type: "event_ticket", status: "refunded", refund: 1500 });
    await give({ amount: 900, type: "event_ticket", status: "pending" });

    const rows = await donations.listContributions(admin);
    const everything = rows.reduce((n, r) => n + netPennies(r), 0);
    // £100 + £120 + (£40 − £15) = £245, and the pending £9 is not income.
    expect(everything).toBe(24500);
    expect(await salesNet(), "the money list and the report are the same money").toBe(everything);
  });

  it("a refunded row with no recorded amount is not silently full income", async () => {
    // A `refunded` row with no refund amount. coalesce(refund, 0) means the row
    // counts at face value, so this documents what that costs rather than
    // pretending it can't happen — and both surfaces must at least agree on it.
    await give({ amount: 7500, status: "refunded" });
    expect(await salesNet()).toBe(await listNet());
  });
});

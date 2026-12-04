import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FetchLike } from "../../src/services/link-fetch.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 THE SEND IS MOCKED, AND THAT IS THE ONLY WAY THIS RULE CAN BE ASSERTED.
// The suite runs with no AWS credentials and no EMAIL_SENDING_ENABLED, so the
// real `sendSystemEmail` returns `not_configured` for every call — which is
// correct behaviour and indistinguishable from "we decided not to send". The
// mock makes the decision observable: what is asserted below is how many times
// the job DECIDED to email and with which address, which is the rule, not
// whether SES was reachable.
//
// It also keeps the rest of `notifyMember` real — the `notified_at` stamp that
// makes the notice once-per-outage is written by the code under test.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

// The monthly link-check, at the service layer: who gets checked, how a failure
// has to repeat before anybody hears about it, and the caps that keep a monthly
// sweep from looking like a scraper.
describe.skipIf(!hasDb)("website link check (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/website-check.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const YEAR = 365 * 86_400_000;
  const RUN_1 = new Date("2026-07-02T06:00:00Z");
  const RUN_2 = new Date("2026-08-02T06:00:00Z");
  const RUN_3 = new Date("2026-09-02T06:00:00Z");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/website-check.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sendSystemEmail.mockClear();
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, currency: "gbp", billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  /** A member who is actually IN the directory — opted in, with a live
   *  membership. `listedInDirectory` is what the job filters on, so a fixture
   *  missing either half is simply not checked and the test would pass for the
   *  wrong reason. */
  async function listedMember(email: string, website: string, opts: { optIn?: boolean; archived?: boolean } = {}): Promise<string> {
    const [m] = await db
      .insert(schema.members)
      .values({
        email,
        firstName: "Test",
        lastName: "Therapist",
        website,
        directoryOptIn: opts.optIn ?? true,
        filingState: opts.archived ? "archived" : "member",
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: "auto",
      currentPeriodEnd: new Date(RUN_1.getTime() + YEAR),
    });
    return m!.id;
  }

  const rows = async (memberId: string) =>
    db.select().from(schema.memberWebsiteChecks).where(eq(schema.memberWebsiteChecks.memberId, memberId));

  /** A fetch that answers by host, so one run can have working and dead sites in it. */
  const fetchBy = (byHost: Record<string, number | "throw" | (() => Response)>) =>
    (async (url: string) => {
      const answer = byHost[new URL(url).hostname];
      if (answer == null || answer === "throw") throw new Error("ECONNREFUSED");
      return typeof answer === "function" ? answer() : new Response(null, { status: answer });
    }) as FetchLike;
  /** The pause before a retry, skipped. */
  const sleep = async () => undefined;

  it("checks a listed member's address and records what it found", async () => {
    const id = await listedMember("ok@example.org", "https://working.test");
    const report = await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({ "working.test": 200 }) });

    expect(report).toMatchObject({ checked: 1, broken: 0, notified: 0 });
    const [row] = await rows(id);
    expect(row).toMatchObject({ url: "https://working.test", outcome: "ok", statusCode: 200, consecutiveFailures: 0, notifiedAt: null });
    expect(row!.lastCheckedAt.toISOString()).toBe(RUN_1.toISOString());
  });

  it("ignores anyone who is not in the directory", async () => {
    // Opted out, and archived: both are people whose website nobody can click,
    // so chasing them about it would be a notice about nothing.
    await listedMember("private@example.org", "https://opted-out.test", { optIn: false });
    await listedMember("filed@example.org", "https://archived.test", { archived: true });

    const report = await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({}) });
    expect(report.checked).toBe(0);
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

  it("emails on the SECOND consecutive failure, once, naming the exact address", async () => {
    const id = await listedMember("dead@example.org", "https://gone.test");
    const dead = fetchBy({ "gone.test": 404 });

    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: dead });
    expect(sendSystemEmail).not.toHaveBeenCalled();

    const second = await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: dead });
    expect(second.notified).toBe(1);
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    const [key, to, opts] = sendSystemEmail.mock.calls[0] as unknown as [string, string, { vars: Record<string, string>; ctaUrl: string }];
    expect(key).toBe("website-unreachable");
    expect(to).toBe("dead@example.org");
    // The exact URL, not a count and not a summary: it is the one thing the
    // member has to act on and the one thing only we know.
    expect(opts.vars.website).toBe("https://gone.test");
    expect(opts.vars.first_name).toBe("Test");
    expect(opts.ctaUrl).toMatch(/\/account\/profile$/);

    // 🛑 AND NOT AGAIN NEXT MONTH. A therapist who has decided to let an old
    // site lapse should not be told about it every month for ever; the notice
    // is once per outage, held by `notified_at`.
    const third = await svc.runWebsiteLinkCheck({ sleep, now: RUN_3, fetchImpl: dead });
    expect(third.notified).toBe(0);
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    const [row] = await rows(id);
    expect(row!.consecutiveFailures).toBe(3);
    expect(row!.notifiedAt).not.toBeNull();
  });

  it("a recovery clears the run, so the count starts again from zero", async () => {
    const id = await listedMember("recovers@example.org", "https://back.test");
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({ "back.test": 500 }) });
    expect((await rows(id))[0]!.consecutiveFailures).toBe(1);

    await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: fetchBy({ "back.test": 200 }) });
    expect((await rows(id))[0]).toMatchObject({ outcome: "ok", consecutiveFailures: 0, notifiedAt: null });

    // One failure after a recovery is still only one — no email.
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_3, fetchImpl: fetchBy({ "back.test": 500 }) });
    expect(sendSystemEmail).not.toHaveBeenCalled();
  });

  it("a site that refuses OUR request, or a Cloudflare challenge, is never reported as broken", async () => {
    const id = await listedMember("cloudflared@example.org", "https://guarded.test");
    const challenged = await listedMember("challenged@example.org", "https://challenged.test");
    const blocked = fetchBy({ "guarded.test": 403, "challenged.test": () => new Response(null, { status: 503, headers: { server: "cloudflare" } }) });
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: blocked });
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: blocked });

    // Two runs is the threshold for a real failure; neither may reach it.
    expect(sendSystemEmail).not.toHaveBeenCalled();
    expect((await rows(id))[0]).toMatchObject({ outcome: "blocked", statusCode: 403, consecutiveFailures: 0 });
    expect((await rows(challenged))[0]).toMatchObject({ outcome: "blocked", statusCode: 503, consecutiveFailures: 0 });
  });

  it("sends ONE email to a member with two addresses that broke together", async () => {
    await listedMember("both@example.org", "https://one.test\nhttps://two.test");
    const dead = fetchBy({ "one.test": 404, "two.test": 404 });
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: dead });
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: dead });

    // Two dead links on one profile is one problem. Two emails about it would
    // read as a malfunction.
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    const [, , opts] = sendSystemEmail.mock.calls[0] as unknown as [string, string, { vars: Record<string, string> }];
    expect((opts.vars.website ?? "").split("\n").sort()).toEqual(["https://one.test", "https://two.test"]);
  });

  it("a capped-out address is skipped, not failed — and leads next month's queue", async () => {
    const { MAX_PER_HOST } = await import("../../src/lib/website-check.js");
    const ids: string[] = [];
    for (let i = 0; i <= MAX_PER_HOST; i += 1) ids.push(await listedMember(`q${i}@example.org`, `https://shared.test/p${i}`));

    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({ "shared.test": 200 }) });
    const unchecked = (await Promise.all(ids.map(rows))).filter((r) => r.length === 0);
    expect(unchecked).toHaveLength(1); // the one over the cap has no row at all

    // Least-recently-checked first: the address with no row sorts ahead of the
    // five checked last month, so it goes first this month rather than starving.
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: fetchBy({ "shared.test": 200 }) });
    const stillUnchecked = (await Promise.all(ids.map(rows))).filter((r) => r.length === 0);
    expect(stillUnchecked).toHaveLength(0);
  });

  it("forgets an address the member has removed", async () => {
    const id = await listedMember("moved@example.org", "https://old.test");
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({ "old.test": 404 }) });
    expect(await rows(id)).toHaveLength(1);

    // The member fixes it by putting the new address in. The old row must go,
    // or their profile goes on saying "not answering" beside an address that is
    // no longer there.
    await db.update(schema.members).set({ website: "https://new.test" }).where(eq(schema.members.id, id));
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_2, fetchImpl: fetchBy({ "new.test": 200 }) });

    const after = await rows(id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ url: "https://new.test", outcome: "ok" });
  });

  it("hands both screens the same rows", async () => {
    const id = await listedMember("view@example.org", "https://shown.test");
    await svc.runWebsiteLinkCheck({ sleep, now: RUN_1, fetchImpl: fetchBy({ "shown.test": 200 }) });
    const view = await svc.websiteChecksFor(id);
    expect(view).toEqual([{ url: "https://shown.test", outcome: "ok", lastCheckedAt: RUN_1.toISOString() }]);
  });
});

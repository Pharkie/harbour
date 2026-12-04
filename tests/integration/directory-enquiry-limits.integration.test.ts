import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 THE THREAT IS SOMEBODY CONTACTING EVERY THERAPIST, NOT PESTERING ONE.
//
// The directory is a hand-verified list of several hundred psychotherapists,
// and the relay puts the Society's own domain in the From line. Per-sender and
// per-target limits do nothing about a sweep: you send each person ONE message
// and stay inside every per-target rule there is. Assume the honeypot loses —
// a language model reads a form better than a regex hides one — and assume
// rented addresses defeat the per-IP limit.
//
// The global cap is the control that does not depend on recognising anybody,
// and this is the test that proves a sweep stops.

describe.skipIf(!hasDb)("the directory enquiry relay's limits (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/directory-enquiries.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/directory/[slug]/enquire.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/directory-enquiries.js");
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/directory/[slug]/enquire.js");
  });

  /** A minimal Astro APIContext for the enquiry route, from a given visitor address. */
  const post = (slug: string, fields: Record<string, string>, ip: string) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return route.POST({
      params: { slug },
      request: new Request("http://localhost/api", { method: "POST", body }),
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      clientAddress: ip,
      locals: { member: null },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
  };
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("🛑 stops a sweep: the whole directory shares one hourly allowance", async () => {
    // One message each to many different members — every per-target and
    // per-sender rule satisfied, which is exactly why this needs its own cap.
    const results: boolean[] = [];
    for (let i = 0; i < svc.GLOBAL_HOURLY_LIMIT + 5; i++) results.push(await svc.consumeGlobalAllowance());

    expect(results.filter(Boolean)).toHaveLength(svc.GLOBAL_HOURLY_LIMIT);
    expect(results.slice(svc.GLOBAL_HOURLY_LIMIT).every((r) => r === false), "everything past the cap is refused").toBe(true);
  });

  it("🛑 junk posts do not spend the shared allowance: a real enquiry still goes through after them", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ name: "UK member", slug: "uk-member", pricePennies: 9000 }).returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({ email: "listed@example.org", firstName: "Listed", lastName: "Therapist", slug: "listed-therapist", directoryOptIn: true, postcode: "N5 1AA" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });

    // Twice the global cap of posts that would email nobody: half invalid, half
    // aimed at no listed therapist. Each from its own address, as a prober's are.
    for (let i = 0; i < svc.GLOBAL_HOURLY_LIMIT * 2; i++) {
      const junk = i % 2 === 0 ? post("listed-therapist", { name: "", email: "x", message: "x" }, `198.51.100.${i}`) : post("no-such-therapist", { name: "A", email: "a@example.com", message: "Any space on Tuesdays?" }, `198.51.100.${i}`);
      const res = await junk;
      expect(res.headers.get("location")).not.toContain("enquiry=sent");
    }

    const res = await post("listed-therapist", { name: "A Visitor", email: "visitor@example.com", message: "Do you have availability on Tuesdays?" }, "203.0.113.50");
    expect(res.headers.get("location"), "a genuine enquiry is accepted").toContain("enquiry=sent");
    const outcomes = (await db.select().from(schema.directoryEnquiries)).map((r) => r.outcome);
    expect(outcomes, "no junk post was turned away by the global cap").not.toContain("rate_limited");
  });

  it("is set low enough to matter — genuine use is about one enquiry every couple of days", () => {
    // If this is ever raised, it should be a decision rather than a drift: at
    // 5/hour, working through 200 listings takes days rather than an evening.
    expect(svc.GLOBAL_HOURLY_LIMIT).toBeLessThanOrEqual(10);
  });

  it("records the target and the outcome, and never the message or the address", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "listed@example.org", firstName: "Dana", lastName: "Listed" })
      .returning({ id: schema.members.id });

    await svc.logEnquiry({ memberId: m!.id, outcome: "sent", senderEmail: "Someone@Example.com", senderIp: "203.0.113.9" });
    const [row] = await db.select().from(schema.directoryEnquiries);

    expect(row?.memberId).toBe(m!.id);
    expect(row?.outcome).toBe("sent");
    // A stranger's address and words are theirs; the therapist has the email.
    const json = JSON.stringify(row);
    expect(json, "the enquirer's address must not be stored").not.toContain("Someone@Example.com");
    expect(json.toLowerCase(), "nor lower-cased").not.toContain("someone@example.com");
    expect(json, "nor their IP").not.toContain("203.0.113.9");
    // But the same sender is recognisable across rows, however the address was
    // typed, which is the abuse question.
    expect(row?.senderEmailSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.senderIpSha256).toMatch(/^[a-f0-9]{64}$/);
    await svc.logEnquiry({ memberId: m!.id, outcome: "honeypot", senderEmail: "  someone@example.com  " });
    const rows = await db.select().from(schema.directoryEnquiries);
    expect(new Set(rows.map((r) => r.senderEmailSha256)).size, "one sender, one hash").toBe(1);
  });

  it("logging never throws, so a broken log cannot stop a real enquiry", async () => {
    await expect(svc.logEnquiry({ memberId: "not-a-uuid", outcome: "sent" })).resolves.toBeUndefined();
  });
});

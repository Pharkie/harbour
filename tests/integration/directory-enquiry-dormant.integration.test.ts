import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 "sent" MEANS DELIVERED, AND WHILE SES IS DORMANT NOTHING IS.
//
// The relay accepts an enquiry whether or not email is configured, because the
// visitor has done their part and a dormant mailer is not their problem. The
// LOG must not agree with the visitor: a member asking "how many enquiries have
// I had?" would get a number inflated by messages nobody received, and an abuse
// investigation would read deliveries that did not happen.
//
// Driven through the real route rather than by calling logEnquiry with the
// answer already in hand — the decision under test is the route's.
describe.skipIf(!hasDb)("an enquiry accepted while email is dormant (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/directory/[slug]/enquire.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let memberId: string;

  const SLUG = "dormant-test-therapist";

  /** A minimal Astro APIContext: the route uses params, request, redirect and the session's member. */
  const post = (slug: string, fields: Record<string, string>, member: { firstName: string; lastName: string; email: string } | null = null) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return route.POST({
      params: { slug },
      request: new Request("http://localhost/api", { method: "POST", body }),
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      clientAddress: "203.0.113.7",
      locals: { member },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
  };

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/directory/[slug]/enquire.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [tier] = await db.insert(schema.membershipTiers).values({ name: "UK member", slug: "uk-member", pricePennies: 9000 }).returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({ email: "listed@example.org", firstName: "Listed", lastName: "Therapist", slug: SLUG, directoryOptIn: true, postcode: "N5 1AA" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    // Listed in the directory needs a CURRENT membership as well as the opt-in.
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "active" });
  });

  const rows = async () => db.select().from(schema.directoryEnquiries);

  it("🛑 logs email_dormant, never sent, when nothing actually left the building", async () => {
    const res = await post(SLUG, { name: "A Visitor", email: "visitor@example.com", message: "Do you have availability on Tuesdays?" });

    // The visitor is told it worked — that half is deliberate and unchanged.
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("enquiry=sent");

    // The record is not told the same thing.
    const [row] = await rows();
    expect(row, "the attempt is logged either way").toBeDefined();
    expect(row?.outcome, "a dormant mailer delivered nothing, so this cannot say sent").toBe("email_dormant");
    expect(row?.memberId, "logged against the member it was aimed at").toBe(memberId);
  });

  it("takes a signed-in enquirer's name and email from the session: the form shows them and posts neither", async () => {
    const res = await post(SLUG, { message: "Do you have availability on Tuesdays?" }, { firstName: "Signed", lastName: "In", email: "signed.in@example.org" });
    expect(res.headers.get("location")).toContain("enquiry=sent");
    const [row] = await rows();
    expect(row?.outcome, "accepted, not refused as missing a name and email").toBe("email_dormant");
  });

  it("still separates a refusal from an acceptance", async () => {
    // The honeypot path is a different outcome and must not be swept into either.
    await post(SLUG, { name: "Bot", email: "bot@example.com", message: "Buy my SEO services", company: "Acme" });
    const [row] = await rows();
    expect(row?.outcome).toBe("honeypot");
  });
});

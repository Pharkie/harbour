import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CONTACT_TOPICS } from "../../src/lib/contact-topics.js";
import { siteServerConfig } from "../../src/site/config.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * ONE RELAY, TWO FRONT DOORS.
 *
 * The page editor can put a "Send us a message" block on any page, and it posts
 * to the SAME /api/contact the contact page has always used — one honeypot, one
 * rate limit, one log, one dormant-email rule. A second endpoint for the block
 * would have meant a second set of spam defences, and the second one is always
 * the weaker.
 *
 * So what has to hold is that the two doors behave identically where it matters
 * and differ only where they should: which mailbox, and where the reader comes
 * back to. Driven through the REAL route — the decisions under test are the
 * route's, not a helper's.
 */
describe.skipIf(!hasDb)("the send-a-message block's relay (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/contact.js");
  let schema: typeof import("../../src/db/schema/index.js");

  /** A minimal Astro APIContext: the route uses request, redirect, clientAddress
   *  and the signed-in member, if any. */
  const post = (fields: Record<string, string>, ip = "203.0.113.9", member: { firstName: string; lastName: string; email: string } | null = null) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return route.POST({
      request: new Request("http://localhost/api/contact", { method: "POST", body }),
      redirect: (url: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: url } }),
      clientAddress: ip,
      locals: { member },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
  };

  const message = { name: "A Visitor", email: "visitor@example.com", message: "Could you tell me about joining?" };

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/contact.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const rows = async () => db.select().from(schema.contactMessages);

  it("returns the reader to the page the block is on, not to /contact", async () => {
    // The whole point of the block: somebody reading /bursary and writing to the
    // office should not be thrown to a different page to read the confirmation.
    const res = await post({ ...message, recipient: "office", next: "/bursary" });
    expect(res.status).toBe(303);
    // 🛑 The recipient is in the query AND the anchor. A page may carry two of
    // these forms, and a shared anchor would mean a shared HTML id and a
    // confirmation appearing on both — so writing to the journal would report
    // that a message to Membership had gone too.
    expect(res.headers.get("location")).toBe("/bursary?status=sent&to=office#send-a-message-office");
  });

  it("🛑 takes a signed-in member's name and email from their record, so the wizard's message form can send", async () => {
    // The last wizard step posts only the message: the member is signed in and
    // the Society holds who they are. Refused as `invalid`, every message from
    // that screen was lost.
    const member = { firstName: "Hannah", lastName: "Okafor", email: "hannah.okafor@example.org" };
    const res = await post({ message: "Could the office check my renewal date?", recipient: "office", next: "/renew/step/done" }, "203.0.113.20", member);
    expect(res.headers.get("location")).toBe("/renew/step/done?status=sent&to=office#send-a-message-office");
    const [row] = await rows();
    expect(row?.senderEmailSha256).toBe(createHash("sha256").update("hannah.okafor@example.org").digest("hex"));
    expect(row?.outcome).toBe("email_dormant");

    // Signed out, the same post is still refused: nobody to take the name from.
    const signedOut = await post({ message: "Could the office check my renewal date?", recipient: "office", next: "/renew/step/done" }, "203.0.113.21");
    expect(signedOut.headers.get("location")).toBe("/renew/step/done?status=invalid&to=office#send-a-message-office");
  });

  it("🛑 REFUSES a crafted return address rather than following it", async () => {
    // The return path is a hidden field on a public form. Without this, a
    // crafted `next` bounces somebody off-site carrying a success message that
    // appears to have come from the Society.
    const away = await post({ ...message, recipient: "office", next: "https://evil.example/thanks" });
    expect(away.headers.get("location")).toBe("/contact?status=sent#contact-form");
    // Protocol-relative is the one that looks internal and is not.
    const protocolRelative = await post({ ...message, recipient: "office", next: "//evil.example" }, "203.0.113.10");
    expect(protocolRelative.headers.get("location")).toBe("/contact?status=sent#contact-form");
    // Slug characters only, and still off-site: a browser reads this as
    // https://203.0.113.8/.
    const numericHost = await post({ ...message, recipient: "office", next: "//3405803784" }, "203.0.113.11");
    expect(numericHost.headers.get("location")).toBe("/contact?status=sent#contact-form");
  });

  it("logs the mailbox it was aimed at and the page it came from", async () => {
    await post({ ...message, recipient: "membership", next: "/bursary" });
    const [row] = await rows();
    expect(row?.recipient, "the KEY, never the address — nothing renders a mailbox").toBe("membership");
    expect(row?.sourcePath, "so a block attracting spam can be found").toBe("/bursary");
  });

  it("🛑 logs a book or film review against `reviews`, and stores no address for it", async () => {
    // The topic exists so /for-contributors need not print the Book Review
    // Editor's personal address. Her address is resolved server-side and must
    // appear in NEITHER the log nor anything a visitor receives — a log row
    // carrying it would leak it in the one place nobody would think to look.
    const reviews = CONTACT_TOPICS.find((t) => t.recipient === "reviews")!;
    await post({ ...message, topic: reviews.label });
    const [row] = await rows();
    expect(row?.recipient).toBe("reviews");
    const address = process.env["BOOK_REVIEWS_EMAIL"] ?? siteServerConfig.bookReviewsEmail;
    if (address) expect(JSON.stringify(row)).not.toContain(address);
    // While SES is dormant nothing leaves the building, and the log says so
    // rather than claiming a delivery — the same rule as every other topic.
    expect(row?.outcome).toBe("email_dormant");
  });

  it("records a honeypot hit, and tells the bot it worked", async () => {
    // A rising honeypot count is the first sign somebody has found a form worth
    // working through — which is only visible if it is written down.
    const res = await post({ ...message, recipient: "office", next: "/bursary", company: "Acme Ltd" });
    expect(res.headers.get("location")).toContain("status=sent");
    const [row] = await rows();
    expect(row?.outcome).toBe("honeypot");
  });

  it("🛑 shares ONE per-sender allowance across every block on the site", async () => {
    // The limit is "how much may one sender put into the Society's inboxes in
    // an hour". A per-page counter would multiply that by the number of pages
    // carrying a block, which is a number the Society can raise by editing a page.
    const ip = "203.0.113.99";
    for (let i = 0; i < 5; i++) await post({ ...message, recipient: "office", next: `/page-${i}` }, ip);
    const refused = await post({ ...message, recipient: "office", next: "/page-last" }, ip);
    expect(refused.headers.get("location")).toBe("/page-last?status=error&to=office#send-a-message-office");
    expect((await rows()).filter((r) => r.outcome === "rate_limited")).toHaveLength(1);
  });

  it("does not store what anybody wrote", async () => {
    // The log answers "did that go?" and "is somebody working through the
    // site?". Keeping the message would make it a copy of the Society's
    // correspondence with no retention rule attached to it.
    await post({ ...message, recipient: "office", next: "/bursary" });
    const [row] = await rows();
    expect(JSON.stringify(row)).not.toContain("Could you tell me about joining");
    expect(JSON.stringify(row), "the sender's address is hashed, not stored").not.toContain("visitor@example.com");
  });
});

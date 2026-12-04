import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// What the Emails list calls "Delivered".
//
// 'sent' means SES accepted the message; delivery is confirmed later by a
// separate event and may never come. Counting 'sent' as delivered would make
// the column read high by exactly the messages whose fate is unknown, which is
// the population it exists to expose.
//
// This pins the distinction with rows of every status at once, so the assertion
// cannot pass by the fixture happening to contain none of the interesting kind.
describe.skipIf(!hasDb)("campaign Delivered stat (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f1", role: "superadmin" as const };
  const campaignId = "00000000-0000-0000-0000-0000000000f2";

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    await db.insert(schema.emailCampaigns).values({
      id: campaignId,
      subject: "Delivery accounting",
      segment: "All members",
      status: "sent",
      recipientCount: 6,
      sentBy: admin.id,
      sentAt: new Date("2026-08-18T10:00:00Z"),
    });
    // One of every status that can exist on a recipient row.
    await db.insert(schema.emailRecipients).values([
      { campaignId, email: "a@example.com", status: "delivered" },
      { campaignId, email: "b@example.com", status: "delivered" },
      { campaignId, email: "c@example.com", status: "clicked" },
      { campaignId, email: "d@example.com", status: "sent" }, // accepted by SES, NOT confirmed
      { campaignId, email: "e@example.com", status: "sent" },
      { campaignId, email: "f@example.com", status: "bounced" },
    ]);
  });

  it("counts arrivals only — 'sent' is not delivered, and nor is 'bounced'", async () => {
    const list = await campaigns.listCampaigns(admin);
    const row = list.find((c) => c.id === campaignId);
    expect(row, "the campaign should be listed").toBeDefined();
    // delivered + delivered + clicked = 3. The two 'sent' and the 'bounced' are out.
    expect(row!.sent).toBe(3);
    // Stated as its own expectation so a regression says which way it went:
    // including 'sent' again would give 5.
    expect(row!.sent).not.toBe(5);
  });

  it("the list roll-up and the single-campaign roll-up agree", async () => {
    // These are two separate queries in campaigns.ts, each with its own copy of the
    // filter. A difference between them is the drift docs/reports.md is about — two
    // screens quoting different numbers for the same campaign.
    const fromList = (await campaigns.listCampaigns(admin)).find((c) => c.id === campaignId);
    const fromDetail = await campaigns.getCampaign(admin, campaignId);
    expect(fromDetail, "the campaign should load on its own page").toBeTruthy();
    expect(fromList!.sent).toBe(fromDetail!.sent);
    expect(fromList!.clicked).toBe(fromDetail!.clicked);
  });

  // Decision 7 of the staff permissions plan: link clicks are shown as counts only.
  // Delivered and bounced stay visible person by person, which is what "was
  // she told?" needs; who clicked, and who booked through a link, do not.
  it("lists each recipient's delivery, never whether they clicked; the clicks stay a count", async () => {
    // A click is recorded as the status AND its time (services/email-events.ts);
    // the count reads the time.
    await db.update(schema.emailRecipients).set({ clickedAt: new Date("2026-08-18T11:00:00Z") }).where(eq(schema.emailRecipients.email, "c@example.com"));
    const detail = await campaigns.getCampaign(admin, campaignId);
    const statuses = detail!.recipients.map((r) => r.status).sort();
    expect(statuses).toEqual(["bounced", "delivered", "delivered", "delivered", "sent", "sent"]);
    for (const r of detail!.recipients) {
      expect(Object.keys(r).sort(), r.email).toEqual(["email", "id", "memberId", "name", "status"]);
    }
    // The count remains, on the campaign itself.
    expect(detail!.clicked).toBe(1);
    // The per-person Delivered agrees with the campaign's Delivered figure.
    expect(detail!.recipients.filter((r) => r.status === "delivered")).toHaveLength(detail!.sent);
  });
});

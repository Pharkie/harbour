import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// What this pins: sendCampaign claims the draft with a conditional UPDATE
// before any work, which is atomic in Postgres. A check-then-act (read the row,
// check `status !== "draft"`, resolve the audience, then write the status)
// leaves a window as wide as the audience resolution, and concurrent sends each
// queue the whole campaign to every recipient. This test drives the SERVICE
// concurrently, which is the same race one layer down.
describe.skipIf(!hasDb)("a campaign cannot be sent twice (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  /** A sendable draft aimed at `n` opted-in people. More than one, so a duplicate
   *  shows up as a ratio rather than a single ambiguous extra row. */
  async function draftFor(n: number): Promise<string> {
    for (let i = 0; i < n; i += 1) {
      await db.insert(schema.members).values({ email: `p${i}@folk.test`, firstName: "P", lastName: String(i), marketingOptIn: true });
    }
    const [view] = await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id });
    const { id } = await campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${view!.id}` });
    return id;
  }

  const rowsFor = async (id: string) => ({
    recipients: (await db.select().from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, id))).length,
    comms: (await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.campaignId, id))).length,
  });

  it(
    "eight concurrent sends deliver ONE copy, not eight",
    async () => {
      const PEOPLE = 5;
      const id = await draftFor(PEOPLE);

      // Fire them together. allSettled, because the losers are supposed to reject.
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => campaigns.sendCampaign(admin, id)));
      const won = results.filter((r) => r.status === "fulfilled");
      const lost = results.filter((r) => r.status === "rejected");

      expect(won, "exactly one caller may send").toHaveLength(1);
      expect(lost, "the other seven are refused").toHaveLength(7);
      for (const r of lost) {
        expect((r as PromiseRejectedResult).reason?.message).toMatch(/already been sent/i);
      }

      // The rows are the real assertion: a refusal that still wrote rows would
      // pass every check above and still mail everybody twice.
      const { recipients, comms } = await rowsFor(id);
      expect(recipients, "one recipient row per person, not eight").toBe(PEOPLE);
      expect(comms, "and nothing on any member's record until a message leaves").toBe(0);
    },
    20_000,
  );

  it("a sequential second send is still refused, and adds nothing", async () => {
    const id = await draftFor(3);
    await campaigns.sendCampaign(admin, id);
    await expect(campaigns.sendCampaign(admin, id)).rejects.toThrow(/already been sent/i);
    expect((await rowsFor(id)).recipients).toBe(3);
  });

  it("a draft whose audience has become unmailable goes BACK to draft, not stuck sending", async () => {
    // The claim is taken before the audience is resolved, so a refusal after it
    // would otherwise strand the campaign as "sending" with no recipients and
    // nothing to drain it — unsendable and un-editable, since editing requires a
    // draft.
    const id = await draftFor(2);
    const [everyone] = await db
      .insert(schema.savedViews)
      .values({ name: "Everyone", scope: "system", filter: {}, position: 0 })
      .returning({ id: schema.savedViews.id });
    await db.update(schema.emailCampaigns).set({ audienceViewId: everyone!.id }).where(eq(schema.emailCampaigns.id, id));

    await expect(campaigns.sendCampaign(admin, id)).rejects.toThrow(/not a mailable audience/i);

    const [row] = await db.select({ status: schema.emailCampaigns.status, sentAt: schema.emailCampaigns.sentAt }).from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, id));
    expect(row?.status, "released, so the office can fix the audience and retry").toBe("draft");
    expect(row?.sentAt).toBeNull();
    expect((await rowsFor(id)).recipients).toBe(0);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { EMAIL_SENDERS } from "../../src/lib/email-senders.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

const hasDb = await testDbAvailable();

/** Whether the mocked transport takes mail ("live") or answers as email being
 *  off does ("off"). Live unless a test says otherwise. */
let transport: "live" | "off" = "live";
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => transport === "live",
    sendEmail: async () => (transport === "off" ? { ok: false, reason: "not_configured" } : { ok: true, id: "ses_1" }),
  };
});

// The person record's "Send a message" box, end to end through the service.
//
// It reinstates a direct send that `915fb3a` removed, so the boundary is the
// thing worth pinning: BULK is still campaigns-only, and what this adds is one
// staff member writing to one member. Two rules follow from that, and each has
// been got wrong somewhere in this codebase before:
//
//  - marketing consent does NOT gate it (correspondence about someone's own
//    membership has to reach a person who has left the newsletter), but
//  - deliverability suppression DOES (a bounced or complained address is about
//    the ADDRESS, and re-sending it damages the domain for everyone).
//
// And a row on the record is an email the member received: with email off
// nothing is logged and the sender is told it did not go, so "Sent" is never
// claimed for a message that did not leave the building.
describe.skipIf(!hasDb)("a staff member's direct message to one member (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let comms: typeof import("../../src/services/communications.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let memberId: string;
  let staffId: string;

  const actor = () => ({ id: staffId, role: "superadmin" as const });

  beforeAll(async () => {
    db = await getTestDb();
    comms = await import("../../src/services/communications.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    transport = "live";
    const [m] = await db
      .insert(schema.members)
      .values({ email: "recipient@example.org", firstName: "Jo", lastName: "Recipient" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    const [s] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "Sam", lastName: "Officer" })
      .returning({ id: schema.members.id });
    staffId = s!.id;
  });

  // The From values come from the real allowlist, not a string typed here — the
  // service validates against that same module, so a test literal would only
  // prove the two halves of one assumption agree.
  const FROM = EMAIL_SENDERS[0]!.address;

  it("logs the staff member's own words against the record, as a direct email", async () => {
    const res = await comms.sendDirectMessage(actor(), memberId, {
      from: FROM,
      subject: "Your renewal",
      body: "Your subscription renews on 1 October — nothing to do.",
    });
    expect(res.id).toBeTruthy();

    const [row] = await db.select().from(schema.memberCommunications);
    expect(row?.memberId).toBe(memberId);
    expect(row?.channel).toBe("email");
    expect(row?.kind).toBe("direct");
    expect(row?.subject).toBe("Your renewal");
    // The typed text, NOT the rendered template — the record shows this under
    // the subject, and the email chrome would bury it.
    expect(row?.body).toBe("Your subscription renews on 1 October — nothing to do.");
    expect(row?.sentBy).toBe(staffId);
  });

  it("🛑 with email off, logs nothing and says it did not go", async () => {
    transport = "off";
    const res = await comms.sendDirectMessage(actor(), memberId, { from: FROM, subject: "Your renewal", body: "A note." });
    expect(res).toMatchObject({ id: "", delivered: false, reason: "not_configured" });
    expect(await db.select().from(schema.memberCommunications)).toEqual([]);
  });

  it("still reaches someone who has opted out of marketing", async () => {
    await db.update(schema.members).set({ marketingOptIn: false }).where((await import("drizzle-orm")).eq(schema.members.id, memberId));
    const res = await comms.sendDirectMessage(actor(), memberId, { from: FROM, subject: "Your renewal", body: "A note." });
    expect(res.id).toBeTruthy();
  });

  it("🛑 refuses an address on the deliverability suppression list", async () => {
    await db.insert(schema.emailSuppressions).values({ email: "recipient@example.org", reason: "bounce" });
    await expect(comms.sendDirectMessage(actor(), memberId, { from: FROM, subject: "Hello", body: "A note." })).rejects.toThrow(/bouncing/);
    expect(await db.select().from(schema.memberCommunications)).toEqual([]);
  });

  it("refuses a From that isn't one of the organisation's mailboxes", async () => {
    await expect(
      comms.sendDirectMessage(actor(), memberId, { from: "chair@totally-not-ours.example", subject: "Hello", body: "A note." }),
    ).rejects.toThrow(new RegExp(`${ORG_SHORT_NAME}'s addresses`));
  });

  it("refuses an archived record, which is what 'archiving stops the mailings' means", async () => {
    const { eq } = await import("drizzle-orm");
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, memberId));
    await expect(comms.sendDirectMessage(actor(), memberId, { from: FROM, subject: "Hello", body: "A note." })).rejects.toThrow(/archived/);
  });
});

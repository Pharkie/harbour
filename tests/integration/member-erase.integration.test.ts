import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load, and defaults to /data/uploads
// — set it before the dynamic imports below so the file assertions write to a
// scratch directory rather than failing on a path that doesn't exist here.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-erase-"));

const hasDb = await testDbAvailable();

// Erasing ONE member record.
//
// The cap is one, and it is enforced here rather than only in the interface:
// design withdrew bulk delete because "an interface should not hold an action
// whose worst case is unrecoverable at scale, however well it is explained",
// and a service that quietly accepts an array would put the cliff back.

describe.skipIf(!hasDb)("erasing a member (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-erase.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-erase.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "o@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    const [m] = await db.insert(schema.members).values({ email: "m@example.org", firstName: "Maya", lastName: "Kosch" }).returning({ id: schema.members.id });
    memberId = m!.id;
  });

  const exists = async () => (await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, memberId))).length === 1;

  it("takes the person's name and id out of an API key's held requests", async () => {
    const [key] = await db.insert(schema.apiKeys).values({ memberId: actor.id, name: "Assistant", prefix: "hb_x", secretHash: "h" }).returning({ id: schema.apiKeys.id });
    const hold = { keyId: key!.id, method: "POST", path: "/api/v1/x", bodyHash: "b", reason: "r" };
    await db.insert(schema.apiKeyHolds).values([
      { ...hold, target: "Maya Kosch", facts: "Record created 1 May 2024", snapshot: "s", targetIds: [memberId], status: "pending" },
      { ...hold, target: "Maya Kosch", facts: "Tier change", targetIds: [memberId], status: "used" },
      { ...hold, target: "Someone else", targetIds: [actor.id], status: "pending" },
    ]);

    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    const holds = await db.select().from(schema.apiKeyHolds);
    expect(holds.filter((h) => h.target === "Maya Kosch" || h.targetIds.includes(memberId) || h.facts?.includes("Record created"))).toEqual([]);
    expect(holds.map((h) => h.status).sort()).toEqual(["pending", "used", "void"]);
    expect(holds.find((h) => h.target === "Someone else")?.status, "another person's hold is untouched").toBe("pending");
  });

  it("🛑 refuses while the membership is live, as archiving does, and erases once it has ended", async () => {
    // A member erased mid-term has paid for the term.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-erase", name: "UK member", pricePennies: 9000 }).returning({ id: schema.membershipTiers.id });
    const nextYear = new Date(Date.now() + 200 * 86_400_000);
    const [ms] = await db
      .insert(schema.memberships)
      .values({ memberId, tierId: tier!.id, status: "active", stripeSubscriptionId: "sub_live", currentPeriodEnd: nextYear })
      .returning({ id: schema.memberships.id });
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: false, reason: "still_a_member" });
    // Auto-renewal off is still a live membership until the date paid to.
    await db.update(schema.memberships).set({ status: "cancelled", cancelAt: nextYear }).where(eq(schema.memberships.id, ms!.id));
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: false, reason: "still_a_member" });
    expect(await exists()).toBe(true);

    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.id, ms!.id));
    // A subscription id is held and there is no Stripe to end it: erasing would
    // lose the only way to find it again, so nothing is erased.
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: false, reason: "stripe_off" });
    expect(await exists()).toBe(true);
    await db.update(schema.memberships).set({ stripeSubscriptionId: null }).where(eq(schema.memberships.id, ms!.id));
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(await exists()).toBe(false);
  });

  it("refuses until the typed name matches, so it can't be reached by return-key reflex", async () => {
    expect(await svc.eraseMember(actor, memberId, "")).toEqual({ ok: false, reason: "name_mismatch" });
    expect(await svc.eraseMember(actor, memberId, "Maya")).toEqual({ ok: false, reason: "name_mismatch" });
    expect(await exists(), "nothing erased on a mismatch").toBe(true);
  });

  it("is not pedantic about capitals or spacing — that tests typing, not intent", async () => {
    expect(await svc.eraseMember(actor, memberId, "  maya   KOSCH ")).toEqual({ ok: true });
    expect(await exists()).toBe(false);
  });

  it("leaves an audit row that survives the person", async () => {
    await svc.eraseMember(actor, memberId, "Maya Kosch");
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted"));
    // subject_id is `on delete set null`, so the link goes but the LABEL stays —
    // which is what makes the log answerable afterwards.
    expect(row?.subjectLabel).toBe("Maya Kosch");
    expect(row?.subjectId).toBeNull();
  });

  it("tells the truth about what is kept, with the reason on the line", async () => {
    await db.insert(schema.contributions).values({ memberId, type: "donation", amountPennies: 2500, status: "succeeded" });
    const inv = await svc.eraseInventory(actor, memberId);
    expect(inv?.partial, "we cannot promise total erasure, so we must not imply it").toBe(true);
    const payments = inv?.kept.find((k) => k.label.includes("payment"));
    expect(payments?.count).toBe(1);
    // The retention period is interpolated from Settings, so the Society
    // asserts the number rather than a developer hard-coding it.
    expect(payments?.reason).toMatch(/6 years/);
  });

  it("lists a committee appointment, which stays unlinked", async () => {
    const [position] = await db.insert(schema.committeePositions).values({ title: "Chair" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: position!.id, memberId });
    const inv = await svc.eraseInventory(actor, memberId);
    expect(inv?.kept.find((k) => k.label === "1 committee appointment")?.reason).toBe("The Society’s record of who held office");
  });

  it("ends a two-sentence reason with a full stop", async () => {
    await db.insert(schema.equalityPrompts).values({ memberId, cycle: "2026", state: "responded" });
    const inv = await svc.eraseInventory(actor, memberId);
    expect(inv?.kept.find((k) => k.label.includes("equality"))?.reason).toMatch(/before answering\.$/);
  });

  it("says nothing is kept when nothing is", async () => {
    const inv = await svc.eraseInventory(actor, memberId);
    expect(inv?.kept).toEqual([]);
    expect(inv?.partial).toBe(false);
  });

  // THE FILES. The erase must take the uploaded files too — photograph,
  // insurance certificate, five-year reflection, CPD evidence, supervision
  // confirmation, a file the Registration Officer attached — or they stay
  // in storage forever, findable by nothing, because the rows naming them are
  // the only index and the cascade destroys those first. These tests write REAL
  // bytes through the storage service and read back through it, so a key the
  // collector misses fails here.
  describe("uploaded files", () => {
    let storage: typeof import("../../src/services/storage.js");
    const bytes = new Uint8Array([1, 2, 3, 4]);

    beforeAll(async () => {
      storage = await import("../../src/services/storage.js");
    });

    /** A member with a photo and a renewal carrying every kind of file. */
    const withFiles = async () => {
      const keys = {
        avatar: `test-erase/${memberId}/avatar.bin`,
        insurance: `test-erase/${memberId}/insurance.bin`,
        cpd: `test-erase/${memberId}/cpd.bin`,
        supervision: `test-erase/${memberId}/supervision.bin`,
        reflection: `test-erase/${memberId}/reflection.bin`,
        officerItem: `test-erase/${memberId}/officer-item.bin`,
      };
      for (const k of Object.values(keys)) await storage.putObject(k, bytes, "application/octet-stream");
      await db.update(schema.members).set({ avatarPath: keys.avatar }).where(eq(schema.members.id, memberId));
      const [sub] = await db
        .insert(schema.accreditationSubmissions)
        .values({ memberId, year: 2026, insuranceEvidenceKey: keys.insurance, reflectionKey: keys.reflection, feeAmountPennies: 0 })
        .returning({ id: schema.accreditationSubmissions.id });
      await db.insert(schema.cpdEntries).values({ submissionId: sub!.id, activityType: 1, evidenceKey: keys.cpd });
      await db.insert(schema.supervisionArrangements).values({ submissionId: sub!.id, supervisorName: "S Upervisor", confirmationKey: keys.supervision });
      await db.insert(schema.accreditationAdminItems).values({ submissionId: sub!.id, visibleToMember: true, body: "Certificate sent by email", fileKey: keys.officerItem });
      return keys;
    };

    it("counts them in the inventory, so the dialog doesn't promise what it can't do", async () => {
      await withFiles();
      const inv = await svc.eraseInventory(actor, memberId);
      expect(inv?.deleted.find((d) => d.label.includes("uploaded files"))?.count).toBe(6);
    });

    it("DELETES them — every one, not just the photograph", async () => {
      const keys = await withFiles();
      expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
      for (const [what, key] of Object.entries(keys)) {
        expect(await storage.getObject(key), `${what} survived the erasure`).toBeNull();
      }
    });
  });

  // email_recipients.member_id is `set null` but its `email` column is NOT
  // NULL, so without this the address and the open/click history would outlive
  // the erasure with no member attached.
  it("scrubs the address from campaign delivery rows, but keeps the do-not-email record", async () => {
    const [camp] = await db.insert(schema.emailCampaigns).values({ subject: "News", blocks: [] }).returning({ id: schema.emailCampaigns.id });
    await db.insert(schema.emailRecipients).values({ campaignId: camp!.id, memberId, email: "m@example.org", status: "sent" });
    // They complained once — the reason the suppression exists.
    await db.insert(schema.emailSuppressions).values({ email: "m@example.org", reason: "complaint" });

    const inv = await svc.eraseInventory(actor, memberId);
    expect(inv?.kept.find((k) => k.label.includes("do-not-email"))?.count, "the office must be able to say why one address is kept").toBe(1);

    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });

    const recips = await db.select({ email: schema.emailRecipients.email, memberId: schema.emailRecipients.memberId }).from(schema.emailRecipients).where(eq(schema.emailRecipients.campaignId, camp!.id));
    expect(recips).toHaveLength(1); // the row survives — the campaign's own history
    expect(recips[0]?.email, "the erased person's address must not outlive them here").toBe("");
    expect(recips[0]?.memberId).toBeNull();

    // Deleting this would silently re-enable delivery to an address that asked
    // us to stop, which is worse for them than holding the string.
    const supp = await db.select({ email: schema.emailSuppressions.email }).from(schema.emailSuppressions).where(eq(schema.emailSuppressions.email, "m@example.org"));
    expect(supp, "the suppression is the one address we keep, deliberately").toHaveLength(1);
  });
});

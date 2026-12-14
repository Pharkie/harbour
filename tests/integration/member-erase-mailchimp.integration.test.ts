import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Erasing a person removes them from the Mailchimp audience for good, while the
// address can still be read: after the row is gone no sync can find it, and an
// archive would keep their name and email there. A Mailchimp refusal does not
// stop the erase; the office is told.
describe.skipIf(!hasDb)("erasing a member removes them from Mailchimp (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/member-erase.js");
  let actor: { id: string; role: "superadmin" };
  const deleted: { audience: string; email: string; rowThere: boolean }[] = [];
  let refuse = false;

  beforeAll(async () => {
    vi.resetModules();
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    vi.doMock("../../src/services/mailchimp.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/services/mailchimp.js")>()),
      deleteMemberPermanently: async (audience: string, email: string) => {
        const rows = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, email));
        deleted.push({ audience, email, rowThere: rows.length > 0 });
        return refuse ? { ok: false as const, reason: "error" as const, detail: "boom" } : { ok: true as const };
      },
    }));
    svc = await import("../../src/services/member-erase.js");
  });
  afterAll(async () => {
    vi.doUnmock("../../src/services/mailchimp.js");
    vi.unstubAllEnvs();
    vi.resetModules();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    deleted.length = 0;
    refuse = false;
    const [staff] = await db.insert(schema.members).values({ email: "o@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "abc123" }, updatedBy: staff!.id });
  });

  const person = async () => {
    const [m] = await db.insert(schema.members).values({ email: "maya@example.org", firstName: "Maya", lastName: "Kosch", marketingOptIn: true }).returning();
    const [dup] = await db
      .insert(schema.members)
      .values({ email: "maya.old@example.org", firstName: "Maya", lastName: "Kosch", mergedIntoId: m!.id, deletedAt: new Date() })
      .returning();
    return { m: m!, dup: dup! };
  };
  const gone = async (id: string) => (await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, id))).length === 0;

  it("permanently deletes the person and each merged duplicate before the rows go", async () => {
    const { m, dup } = await person();
    expect(await svc.eraseMember(actor, m.id, "Maya Kosch")).toEqual({ ok: true });
    expect(deleted.map((d) => d.email).sort()).toEqual(["maya.old@example.org", "maya@example.org"]);
    expect(deleted.every((d) => d.audience === "abc123" && d.rowThere)).toBe(true);
    expect(await gone(m.id)).toBe(true);
    expect(await gone(dup.id)).toBe(true);
  });

  it("a Mailchimp failure still erases, and is reported and recorded", async () => {
    refuse = true;
    const { m } = await person();
    const r = await svc.eraseMember(actor, m.id, "Maya Kosch");
    if (r.ok && r.mailchimpByHand) r.mailchimpByHand.sort();
    expect(r).toEqual({ ok: true, mailchimpByHand: ["maya.old@example.org", "maya@example.org"].sort() });
    expect(await gone(m.id)).toBe(true);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted"));
    expect((audit[0]!.detail as { mailchimpByHand?: number }).mailchimpByHand).toBe(2);
  });

  it("the add-on switched off after syncing: nothing is sent, and the addresses are left for the office", async () => {
    await db.update(schema.extensionSettings).set({ enabled: false });
    const { m } = await person();
    const r = await svc.eraseMember(actor, m.id, "Maya Kosch");
    if (r.ok && r.mailchimpByHand) r.mailchimpByHand.sort();
    expect(r).toEqual({ ok: true, mailchimpByHand: ["maya.old@example.org", "maya@example.org"] });
    expect(deleted).toEqual([]);
  });

  it("the API key gone but an audience still set: nothing is sent, and the addresses are left for the office", async () => {
    vi.stubEnv("MAILCHIMP_API_KEY", "");
    try {
      const { m } = await person();
      const r = await svc.eraseMember(actor, m.id, "Maya Kosch");
      if (r.ok && r.mailchimpByHand) r.mailchimpByHand.sort();
      expect(r).toEqual({ ok: true, mailchimpByHand: ["maya.old@example.org", "maya@example.org"] });
      expect(deleted).toEqual([]);
    } finally {
      vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    }
  });

  it("the live audience off production: nothing is sent, and the addresses are left for the office", async () => {
    await db.update(schema.extensionSettings).set({ settings: { audienceId: "0447d7df88" } });
    const { m } = await person();
    const r = await svc.eraseMember(actor, m.id, "Maya Kosch");
    if (r.ok && r.mailchimpByHand) r.mailchimpByHand.sort();
    expect(r).toEqual({ ok: true, mailchimpByHand: ["maya.old@example.org", "maya@example.org"] });
    expect(deleted).toEqual([]);
  });

  it("with no audience ever set, erasing skips Mailchimp quietly", async () => {
    await db.delete(schema.extensionSettings);
    const { m } = await person();
    expect(await svc.eraseMember(actor, m.id, "Maya Kosch")).toEqual({ ok: true });
    expect(deleted).toEqual([]);
  });
});

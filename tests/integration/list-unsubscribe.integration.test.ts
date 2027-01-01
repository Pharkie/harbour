import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/** What reached either transport, with the address for the mail app's button. */
const sent: { to: string; listUnsubscribe?: string }[] = [];

vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  isEmailConfigured: () => true,
  sendEmail: async (msg: { to: string | string[]; listUnsubscribe?: string }) => {
    sent.push({ to: String(msg.to), listUnsubscribe: msg.listUnsubscribe });
    return { ok: true, id: `ses_${sent.length}` };
  },
}));
vi.mock("../../src/services/ses.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/ses.js")>()),
  isSesConfigured: () => true,
  sesSendRate: async () => 1000,
  sendSes: async (msg: { to: string | string[]; listUnsubscribe?: string }) => {
    sent.push({ to: String(msg.to), listUnsubscribe: msg.listUnsubscribe });
    return { ok: true, messageId: `ses_${sent.length}` };
  },
}));

// Bulk email carries the address of its own footer's unsubscribe link, for the
// mail app's button, and a POST there does what pressing that link does.
describe.skipIf(!hasDb)("one-click unsubscribe (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let links: typeof import("../../src/services/unsubscribe.js");
  let press: typeof import("../../src/services/unsubscribe-press.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
  const DAY = 24 * 60 * 60 * 1000;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    links = await import("../../src/services/unsubscribe.js");
    press = await import("../../src/services/unsubscribe-press.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min", marketingOptIn: false });
  });

  const person = async (email: string, extra: Partial<typeof import("../../src/db/schema/index.js").members.$inferInsert> = {}) =>
    (await db.insert(schema.members).values({ email, firstName: "P", lastName: "One", marketingOptIn: true, ...extra }).returning({ id: schema.members.id }))[0]!.id;
  const view = async () => (await db.insert(schema.savedViews).values({ name: "Folk", scope: "shared", filter: { q: "@folk.test" } }).returning({ id: schema.savedViews.id }))[0]!.id;
  const event = async () =>
    (await db.insert(schema.events).values({ title: "Workshop", slug: "workshop", startsAt: new Date(Date.now() + 30 * DAY), published: true }).returning())[0]!;
  const optOuts = (memberId: string) => db.select().from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, memberId));
  const oneClick = (url: string) => press.answerOneClick(new URL(url).searchParams);

  it("a campaign carries its footer's own unsubscribe address", async () => {
    const id = await person("a@folk.test");
    const campaigns = await import("../../src/services/campaigns.js");
    const draft = await campaigns.saveDraft(admin, { subject: "Hello", blocks: [{ type: "text", text: "Body" }], audienceKey: `view:${await view()}` });
    await campaigns.sendCampaign(admin, draft.id);
    await db.update(schema.emailCampaigns).set({ sendsAt: new Date(Date.now() - 1000) }).where(eq(schema.emailCampaigns.id, draft.id));
    await campaigns.drainCampaign(draft.id);
    const [camp] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, draft.id));
    expect(sent).toEqual([{ to: "a@folk.test", listUnsubscribe: links.marketingFooterLinks(id, camp!.category).unsubscribe!.url }]);
  });

  it("a reminder to book carries it, and an attendance reminder does not", async () => {
    const id = await person("a@folk.test");
    const booked = await person("b@folk.test");
    const ev = await event();
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: booked });
    const reminders = await import("../../src/services/event-reminders.js");
    const book = await reminders.addEventReminder(admin, ev.id, `view:${await view()}`, 7);
    await reminders.setAttendReminder(admin, ev.id, true, 1);
    const rows = await db.select().from(schema.eventReminders).where(eq(schema.eventReminders.eventId, ev.id));
    for (const r of rows) await reminders.runEventReminder(r.id, r.sendAt.getTime());
    expect(rows.map((r) => r.id)).toContain(book.id);
    expect(sent.find((m) => m.to === "a@folk.test")?.listUnsubscribe).toBe(links.marketingFooterLinks(id, "event-reminders").unsubscribe!.url);
    expect(sent.find((m) => m.to === "b@folk.test")).toMatchObject({ listUnsubscribe: undefined });
  });

  it("an expired held booking's email carries it", async () => {
    const id = await person("a@folk.test");
    const ev = await event();
    await db.update(schema.events).set({ bookingOpen: true }).where(eq(schema.events.id, ev.id));
    const { sendHoldExpiredEmail } = await import("../../src/services/event-seat-hold.js");
    expect(await sendHoldExpiredEmail(id, ev.id, "6f9619ff-8b86-4d01-b42d-00cf4fc964ff")).toBe(true);
    expect(sent).toEqual([{ to: "a@folk.test", listUnsubscribe: links.marketingFooterLinks(id, "event-reminders").unsubscribe!.url }]);
  });

  it("the POST opts them out of that category, 200, with no cookie or redirect, and a second press re-dates it", async () => {
    const id = await person("a@folk.test");
    const url = links.marketingFooterLinks(id, "event-reminders").unsubscribe!.url;
    const res = await oneClick(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect((await optOuts(id)).map((p) => p.category)).toEqual(["event-reminders"]);
    await db.update(schema.memberEmailPrefs).set({ createdAt: new Date(0) }).where(eq(schema.memberEmailPrefs.memberId, id));
    await oneClick(url);
    expect((await optOuts(id))[0]!.createdAt.getTime()).toBeGreaterThan(Date.now() - DAY);
  });

  it("a merged record's address reaches the kept record", async () => {
    const kept = await person("kept@folk.test");
    const gone = await person("gone@folk.test", { mergedIntoId: kept, deletedAt: new Date() });
    await oneClick(links.marketingFooterLinks(gone, "event-reminders").unsubscribe!.url);
    expect((await optOuts(kept)).map((p) => p.category)).toEqual(["event-reminders"]);
  });

  it("a bad or unknown token gets the same answer and changes nothing", async () => {
    const id = await person("a@folk.test");
    const good = await oneClick(links.marketingFooterLinks("00000000-0000-0000-0000-00000000dead", "event-reminders").unsubscribe!.url);
    const bad = await oneClick(`http://x/unsubscribe?m=${id}&c=event-reminders&t=nonsense`);
    const none = await oneClick("http://x/unsubscribe");
    for (const res of [bad, none]) {
      expect([res.status, await res.text()]).toEqual([good.status, await good.clone().text()]);
    }
    expect(await optOuts(id)).toEqual([]);
  });
});

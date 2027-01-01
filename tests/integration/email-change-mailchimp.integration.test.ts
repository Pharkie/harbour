import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("Mailchimp retirement after an address change (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members-update.js");
  let memberId: string;

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const viaKey = { ...admin, viaKey: { id: "k", name: "Claude", grants: { "person.basic": "edit", "person.contact": "read" } as never } };
  const OLD = "jane.hollis@example.org";
  const NEW = "jane@newmail.example";
  const TYPO = "john.smith@example.org";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members-update.js");
  });

  afterAll(async () => {
    await resetDb();
  });

  // A stand-in for the audience: who is on it, and every request made.
  const contacts = new Map<string, string>();
  // When a contact last changed, as `last_changed` reports it.
  const changed = new Map<string, string>();
  // What Mailchimp keeps on a contact besides its status.
  const kept = new Map<string, { tags: string[]; merge: Record<string, string> }>();
  const keep = (email: string) => kept.get(email) ?? kept.set(email, { tags: [], merge: {} }).get(email)!;
  let calls: string[] = [];
  let down: string[] = [];
  let audienceThere = true;
  // Mailchimp will not take a contact back (compliance state).
  let compliance = false;
  let listingDown = false;
  let onListing: (() => Promise<void>) | null = null;
  // Run once, as Mailchimp is asked about the new address.
  let onAsked: (() => Promise<unknown>) | null = null;
  // A write that is applied and never answered.
  let unanswered = false;
  // Mailchimp will not add an address at all.
  let refused = false;
  // Contacts in the account's other audiences.
  let elsewhere = 0;
  const hash = (email: string) => createHash("md5").update(email).digest("hex");
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const mailchimp = async (url: string, opts: RequestInit = {}): Promise<Response> => {
    const method = opts.method ?? "GET";
    const path = new URL(url).pathname.replace("/3.0/lists", "");
    const [, audience, , id, action] = path.split("/");
    const email = [...contacts.keys()].find((e) => hash(e) === id);
    calls.push(`${method} ${email ?? id ?? audience ?? "lists"}${action ? ` ${action === "actions" ? "delete-permanent" : action}` : ""}`);
    if (down.includes(method)) return new Response("down", { status: 503 });
    if (!audience) return json({ lists: [{ stats: { member_count: contacts.size + elsewhere, unsubscribe_count: 0 } }], total_items: 1 });
    if (!audienceThere) return json({}, 404);
    if (!path.includes("/members")) return json({ name: "Office", stats: {} });
    if (!id) {
      // As the real one: the default listing leaves archived contacts out, and
      // `status=archived` lists only them.
      const only = new URL(url).searchParams.get("status");
      if (listingDown && !only) return new Response("down", { status: 503 });
      if (!only) await onListing?.();
      const members = [...contacts].filter(([, status]) => (only ? status === only : status !== "archived")).map(([email_address, status]) => ({ email_address, status, last_changed: changed.get(email_address) }));
      return json({ members, total_items: members.length });
    }
    if (action === "tags") {
      if (email) keep(email).tags = (JSON.parse(String(opts.body)) as { tags: { name: string }[] }).tags.map((t) => t.name);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && id === hash(NEW) && onAsked) {
      const run = onAsked;
      onAsked = null;
      await run();
    }
    if (method === "PUT" || method === "PATCH") {
      const body = JSON.parse(String(opts.body)) as { email_address: string; status?: string; status_if_new?: string; merge_fields?: Record<string, string> };
      if (method === "PATCH" && !email) return json({}, 404);
      // 200 for an archived contact, which stays archived unless `status` is sent.
      const address = email ?? body.email_address;
      if (refused && !email) return json({ title: "Invalid Resource" }, 400);
      if (compliance && body.status && contacts.get(address) === "archived") return json({ title: "Member In Compliance State" }, 400);
      const status = body.status ?? contacts.get(address) ?? body.status_if_new!;
      if (contacts.get(address) !== status) changed.set(address, new Date().toISOString());
      contacts.set(address, status);
      Object.assign(keep(address).merge, body.merge_fields);
      if (unanswered) return new Response("late", { status: 504 });
      return json({ email_address: address, status });
    }
    if (!email) return json({}, 404);
    if (method === "GET") return json({ status: contacts.get(email), last_changed: changed.get(email) });
    if (method === "DELETE") {
      // As the real one: an archived contact cannot be archived again.
      if (contacts.get(email) === "archived") return json({ title: "Method Not Allowed" }, 405);
      contacts.set(email, "archived");
      changed.set(email, new Date().toISOString());
    }
    if (action === "actions") contacts.delete(email);
    return new Response(null, { status: 204 });
  };

  const sync = async () => (await import("../../src/services/mailchimp-sync.js")).syncMailchimpAudience();
  /** The nightly run, this many days on. */
  const night = async (days = 0) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + days * 24 * 60 * 60 * 1000);
    try {
      return await sync();
    } finally {
      vi.useRealTimers();
    }
  };
  const archives = () => calls.filter((c) => c.startsWith("DELETE "));
  const erasures = () => calls.filter((c) => c.endsWith("delete-permanent")).map((c) => c.split(" ")[1]).sort();
  const notes = async () => db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, memberId));
  const rows = () => db.select().from(schema.mailchimpFormerAddresses);
  /** Former addresses not yet dealt with. */
  const pending = async () => {
    const held = new Set((await db.select({ email: schema.members.email }).from(schema.members)).map((m) => m.email));
    return (await rows()).filter((r) => r.archivedFrom === null && !held.has(r.email)).map((r) => r.email);
  };
  const change = (email = NEW, id = memberId) => members.updateMember(admin, id, { email });
  /** A link emailed to their address was used. */
  const prove = async (id: string) => {
    await db.insert(schema.auditLog).values({ actorLabel: "them", action: "auth.password_set", subjectId: id, detail: { via: "reset-link" } });
  };
  const add = async (values: Partial<typeof schema.members.$inferInsert>) => (await db.insert(schema.members).values({ email: NEW, firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis", ...values }).returning())[0]!;
  const merge = async (keep: string, gone: string) => (await import("../../src/services/member-merge.js")).mergeMembers(admin, keep, gone);
  const erase = async (id = memberId) => {
    const result = await (await import("../../src/services/member-erase.js")).eraseMember(admin, id, "Jane Hollis");
    expect(result).toMatchObject({ ok: true });
    return result.ok ? { byHand: result.mailchimpByHand ?? [], check: result.mailchimpToCheck ?? [] } : null;
  };
  const confirmLink = async () => {
    const { requestEmailChange, confirmEmailChange } = await import("../../src/services/email-change.js");
    await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(eq(schema.members.id, memberId));
    const request = await requestEmailChange(memberId, NEW);
    if (!request.ok) throw new Error("arrange");
    const token = request.path.split("/").pop()!;
    return () => confirmEmailChange({ id: memberId, role: "member" }, token);
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    calls = [];
    down = [];
    audienceThere = true;
    compliance = false;
    listingDown = false;
    onListing = null;
    onAsked = null;
    unanswered = false;
    refused = false;
    elsewhere = 0;
    contacts.clear();
    kept.clear();
    changed.clear();
    contacts.set(OLD, "subscribed").set(NEW, "subscribed");
    vi.stubEnv("HARBOUR_ENV", "test");
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    vi.stubGlobal("fetch", mailchimp);
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: "office@example.org", firstName: "Office", lastName: "Admin", fullName: "Office Admin" });
    memberId = (await add({ email: OLD, marketingOptIn: true })).id;
    await prove(memberId);
    await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "office" }, updatedBy: admin.id });
  });

  it("archives only a committed change, never a case change or rejected edit", async () => {
    await change(OLD.toUpperCase());
    await expect(change("office@example.org")).rejects.toThrow();
    expect(calls).toEqual([]);
    await change();
    expect(archives()).toEqual([`DELETE ${OLD}`]);
    expect(await notes()).toEqual([]);
  });

  it("archives once on confirmation, never on request or link replay", async () => {
    const confirm = await confirmLink();
    expect(archives()).toEqual([]);
    expect(await confirm()).toMatchObject({ state: "changed" });
    await confirm();
    expect(archives()).toEqual([`DELETE ${OLD}`]);
  });

  it("leaves a mistyped address alone, at the correction and at erasure", async () => {
    contacts.delete(NEW);
    contacts.set(TYPO, "subscribed");
    await change(TYPO);
    calls = [];
    await change(OLD);
    await night();
    expect(archives()).toEqual([]);
    expect(await notes()).toMatchObject([{ author: "Mailchimp", body: expect.stringContaining(`${TYPO} is still on the Mailchimp list`) }]);
    expect(await erase()).toEqual({ byHand: [], check: [TYPO] });
    expect(erasures()).toEqual([OLD]);
    expect(contacts.get(TYPO)).toBe("subscribed");
  });

  it("takes away the note about their own address once it is corrected back", async () => {
    await db.delete(schema.auditLog);
    contacts.delete(NEW);
    await change(TYPO);
    expect(await notes()).toMatchObject([{ body: expect.stringContaining(OLD) }]);
    await change(OLD);
    expect(await notes()).toEqual([]);
    expect(archives()).toEqual([]);
  });

  const neverAsk = (id = memberId) => db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, id));
  /** A link emailed to the address they have now was used. */
  const confirmed = () => prove(memberId);
  /** The office changes it, and they confirm the new one. */
  const moved = async (email = NEW) => {
    await change(email);
    await confirmed();
  };
  const waiting = expect.stringContaining(`still goes to ${OLD}, and moves once they use a link`);
  const person = async () => (await db.select().from(schema.members).where(eq(schema.members.id, memberId)))[0]!;

  it.each(["staff edit", "confirmation link"])("moves the subscription of somebody never asked after a %s, recording no consent", async (how) => {
    contacts.delete(NEW);
    await neverAsk();
    const before = await person();
    if (how === "staff edit") {
      await change();
      await night();
      // The office's word alone adds nobody.
      expect([contacts.has(NEW), contacts.get(OLD)]).toEqual([false, "subscribed"]);
      expect(await notes()).toMatchObject([{ body: waiting }]);
      await confirmed();
    } else {
      const confirm = await confirmLink();
      await night();
      expect([contacts.get(OLD), contacts.has(NEW)]).toEqual(["subscribed", false]);
      await confirm();
    }
    // Never in the request: it would wait for the nightly run's lock.
    expect([contacts.has(NEW), contacts.get(OLD)]).toEqual([false, "subscribed"]);
    await night();
    expect([contacts.get(NEW), contacts.get(OLD)]).toEqual(["subscribed", "archived"]);
    expect(kept.get(NEW)?.merge).toEqual({ FNAME: "Jane", LNAME: "Hollis" });
    expect(await notes()).toEqual([]);
    const after = await person();
    expect([after.marketingOptIn, after.marketingOptInAt, after.newsletterOptInAt, after.marketingOptInSource]).toEqual([before.marketingOptIn, before.marketingOptInAt, before.newsletterOptInAt, before.marketingOptInSource]);
  });

  it("only retires the old address where the new one is already on the list", async () => {
    await neverAsk();
    await change();
    await night();
    expect(contacts.get(OLD)).toBe("subscribed");
    await confirmed();
    await night();
    expect(calls.filter((c) => c.startsWith("PUT ") && c.includes("jane"))).toEqual([]);
    expect([contacts.get(OLD), await notes()]).toEqual(["archived", []]);
  });

  it("counts only the last address after a second correction, and moves months later", async () => {
    contacts.delete(NEW);
    await db.delete(schema.auditLog);
    await neverAsk();
    await change(TYPO);
    await change();
    await night();
    await night(90);
    expect([...contacts.keys()]).not.toContain(NEW);
    expect(await notes()).toMatchObject([{ body: waiting }]);
    await confirmed();
    await night(91);
    expect([contacts.get(OLD), contacts.get(NEW), contacts.has(TYPO)]).toEqual(["archived", "subscribed", false]);
    expect(await notes()).toEqual([]);
  });

  it("does not move from an address the office typed and nobody confirmed", async () => {
    contacts.delete(NEW);
    await db.delete(schema.auditLog);
    await neverAsk();
    // A stranger's subscription, at the mistyped address.
    contacts.set(TYPO, "subscribed");
    await change(TYPO);
    await moved();
    await night();
    expect([contacts.get(OLD), contacts.get(NEW), contacts.get(TYPO)]).toEqual(["archived", "subscribed", "subscribed"]);
  });

  it("follows a typo at somebody who uses the link, and follows the correction from there", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved(TYPO);
    await night();
    expect([contacts.get(OLD), contacts.get(TYPO)]).toEqual(["archived", "subscribed"]);
    await moved();
    await night();
    expect([contacts.get(TYPO), contacts.get(NEW)]).toEqual(["archived", "subscribed"]);
  });

  it("drops the wait when the old address leaves the list", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await change();
    contacts.set(OLD, "unsubscribed");
    await night();
    expect([await notes(), await pending()]).toEqual([[], []]);
    await confirmed();
    await night();
    expect(contacts.has(NEW)).toBe(false);
  });

  it.each(["proved", "never proved"])("moves nothing for somebody who says no while it waits, and retires an old address %s", async (old) => {
    contacts.delete(NEW);
    if (old === "never proved") await db.delete(schema.auditLog);
    await neverAsk();
    await change();
    await db.update(schema.members).set({ unsubscribedAt: new Date() }).where(eq(schema.members.id, memberId));
    await confirmed();
    await night();
    expect([contacts.has(NEW), contacts.get(OLD), await notes()]).toEqual([false, "archived", []]);
  });

  it("keeps waiting through a merge, until the kept address is confirmed", async () => {
    contacts.delete(NEW);
    await db.delete(schema.auditLog);
    await neverAsk();
    await change();
    const keep = await add({ email: "jane@third.example", marketingOptIn: false });
    await merge(keep.id, memberId);
    await night();
    expect([contacts.get(OLD), contacts.has("jane@third.example")]).toEqual(["subscribed", false]);
    await prove(keep.id);
    await night();
    expect([contacts.get(OLD), contacts.get("jane@third.example")]).toEqual(["archived", "subscribed"]);
  });

  it("erasing while it waits lists the old address for the office to check", async () => {
    contacts.delete(NEW);
    await db.delete(schema.auditLog);
    await neverAsk();
    await change();
    expect(await erase()).toEqual({ byHand: [], check: [OLD] });
    expect(contacts.get(OLD)).toBe("subscribed");
  });

  it.each(["unsubscribed", "cleaned", "pending", "archived", "on the do-not-email list"])("leaves both alone, with a note, where the new address is %s", async (state) => {
    await neverAsk();
    if (state === "on the do-not-email list") {
      contacts.delete(NEW);
      await db.insert(schema.emailSuppressions).values({ email: NEW, reason: "bounce" });
    } else contacts.set(NEW, state);
    await moved();
    await night();
    await night(1);
    expect([contacts.get(OLD), contacts.get(NEW)]).toEqual(["subscribed", state === "on the do-not-email list" ? undefined : state]);
    expect(await notes()).toMatchObject([{ body: expect.stringContaining(`${OLD} is still on the Mailchimp list`) }]);
  });

  it.each(["unsubscribed", "cleaned", "archived", "missing"])("adds nobody when the old address is %s", async (state) => {
    contacts.delete(NEW);
    if (state === "missing") contacts.delete(OLD);
    else contacts.set(OLD, state);
    await neverAsk();
    await change();
    await night();
    expect([contacts.has(NEW), await notes()]).toEqual([false, []]);
  });

  it("does not move a subscription whose address has complained", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await db.insert(schema.emailSuppressions).values({ email: OLD, reason: "complaint" });
    await moved();
    expect([contacts.get(OLD), contacts.has(NEW)]).toEqual(["archived", false]);
  });

  it("moves it back when a wrong address is corrected", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved(TYPO);
    await night();
    await moved(OLD);
    await night();
    expect([contacts.get(OLD), contacts.get(TYPO)]).toEqual(["subscribed", "archived"]);
    expect(await notes()).toEqual([]);
  });

  it.each(["they are corrected back to it", "somebody else takes it", "the office types another"])("keeps the old address if, as the run moves them, %s", async (what) => {
    contacts.delete(NEW);
    await neverAsk();
    await moved();
    // The run has decided to move them and is waiting for the addition lock,
    // held here, when the record changes.
    const { withDatabaseSessionLock } = await import("../../src/db/client.js");
    let holder: Promise<unknown> = Promise.resolve();
    onAsked = () => new Promise<void>((acquired) => {
      holder = withDatabaseSessionLock("mailchimp-contact-additions", async () => {
        acquired();
        await new Promise((r) => setTimeout(r, 500));
        if (what === "somebody else takes it") await add({ email: OLD, marketingOptIn: false });
        else await change(what === "the office types another" ? TYPO : OLD);
      });
    });
    await night();
    await holder;
    await night();
    expect([contacts.get(OLD), contacts.has(NEW), contacts.has(TYPO)]).toEqual(["subscribed", false, false]);
  });

  it("takes a write Mailchimp applied but never answered as Harbour's own", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved();
    unanswered = true;
    await night();
    unanswered = false;
    await night();
    expect([contacts.get(OLD), (await rows()).find((r) => r.email === NEW)?.theirs]).toEqual(["archived", true]);
  });

  it("stops trying an address Mailchimp will not add, and says the old one was left", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved();
    refused = true;
    await night();
    await night(1);
    await night(9);
    expect(calls.filter((c) => c.startsWith("PUT ") && c.includes(hash(NEW)))).toHaveLength(1);
    expect(await notes()).toMatchObject([{ body: expect.stringContaining(`${OLD} is still on the Mailchimp list, and Harbour has left it alone`) }]);
  });

  it("clears the note of a week's failure once there is nothing left to move", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved();
    down = ["PUT"];
    await night();
    await night(8);
    expect(await notes()).toMatchObject([{ body: expect.stringContaining("after a week of tries") }]);
    contacts.set(OLD, "unsubscribed");
    await night(9);
    expect([await notes(), await pending()]).toEqual([[], []]);
  });

  it("counts moves under the 100 new-contact stop", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved();
    await db.insert(schema.members).values(Array.from({ length: 100 }, (_, i) => ({ email: `new${i}@example.org`, firstName: "New", lastName: "Joiner", marketingOptIn: true })));
    await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, admin.id));
    await sync();
    expect([contacts.has(NEW), contacts.get(OLD)]).toEqual([false, "subscribed"]);
    const [settings] = await db.select().from(schema.extensionSettings);
    expect(settings!.lastError).toContain("would create");
  });

  it("tries again until Mailchimp takes the new address, and only then retires the old", async () => {
    contacts.delete(NEW);
    await neverAsk();
    down = ["PUT"];
    await moved();
    await night();
    expect([archives(), await notes()]).toEqual([[], []]);
    down = [];
    await night(1);
    expect([contacts.get(NEW), contacts.get(OLD)]).toEqual(["subscribed", "archived"]);
  });

  it("leaves a contact Mailchimp will not take back, and notes it", async () => {
    contacts.delete(NEW);
    await neverAsk();
    await moved(TYPO);
    await night();
    compliance = true;
    await moved(OLD);
    await night();
    await night(1);
    expect([contacts.get(OLD), contacts.get(TYPO)]).toEqual(["archived", "subscribed"]);
    expect(await notes()).toMatchObject([{ body: expect.stringContaining(TYPO) }]);
    expect(calls.filter((c) => c === `PUT ${OLD}`)).toHaveLength(1);
  });

  it("adds nobody past the plan limit", async () => {
    contacts.delete(NEW);
    elsewhere = 1500;
    await neverAsk();
    await moved();
    await night();
    await night(8);
    expect([contacts.has(NEW), contacts.get(OLD)]).toEqual([false, "subscribed"]);
    // A pause, not a failure to archive the old address.
    expect(await notes()).toEqual([]);
    const [settings] = await db.select().from(schema.extensionSettings);
    expect(settings!.lastError).toContain("plan limit");
  });

  it("leaves no clean run behind a move held at the plan limit", async () => {
    contacts.delete(NEW);
    elsewhere = 1500;
    // Nobody else to add: the move is the only thing held back.
    await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, admin.id));
    await neverAsk();
    await moved();
    await night();
    const [settings] = await db.select().from(schema.extensionSettings);
    expect(settings!.lastError).toContain("plan limit");
  });

  it("leaves an address nobody has proved out of the export", async () => {
    await db.delete(schema.auditLog);
    await change();
    const { exportMemberRecord } = await import("../../src/services/member-export.js");
    const data = JSON.parse((await exportMemberRecord(admin, memberId))!.json) as { formerMailingListAddresses: unknown[] };
    expect(data.formerMailingListAddresses).toEqual([]);
  });

  it.each([["copy", 0], ["send", 1]])("counts a password set from a reset link staff chose to %s as proof %s times", async (route, proofs) => {
    await db.delete(schema.auditLog);
    await db.insert(schema.auditLog).values({ actorLabel: "staff", action: "member.password_reset_link", subjectId: memberId, detail: { route }, createdAt: new Date(Date.now() - 60_000) });
    await prove(memberId);
    await change();
    expect(archives()).toHaveLength(proofs);
  });

  it("tells the office to delete what is known to be theirs, and to check what is not", async () => {
    await change();
    await db.insert(schema.mailchimpFormerAddresses).values([
      { memberId, audienceId: "office", email: "proved@example.org", theirs: true },
      { memberId, audienceId: "office", email: TYPO, theirs: false },
    ]);
    contacts.set(OLD, "subscribed").set("proved@example.org", "subscribed").set(TYPO, "subscribed");
    expect(await erase()).toEqual({ byHand: ["proved@example.org"], check: expect.arrayContaining([OLD, TYPO]) });
  });

  it("splits the same way while Mailchimp is off", async () => {
    await db.update(schema.extensionSettings).set({ enabled: false });
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: TYPO, theirs: false });
    expect(await erase()).toEqual({ byHand: [OLD], check: [TYPO] });
  });

  it("archives an address Harbour itself put on the list for them", async () => {
    await db.delete(schema.auditLog);
    contacts.clear();
    await night();
    expect(contacts.get(OLD)).toBe("subscribed");
    await change();
    await night();
    expect(archives()).toEqual([`DELETE ${OLD}`]);
    expect(await notes()).toEqual([]);
  });

  it("does not take a link used before staff changed the address as proof of the new one", async () => {
    contacts.set(TYPO, "subscribed");
    await change(TYPO);
    calls = [];
    await change();
    expect(archives()).toEqual([]);
  });

  it("counts an archived contact as left archived, not synced, on every path", async () => {
    contacts.set(OLD, "archived");
    const service = await import("../../src/services/mailchimp-sync.js");
    const result = await sync();
    // The office admin is the one synced.
    expect(result).toMatchObject({ synced: 1, leftArchived: 1, failed: 0 });
    expect(service.syncSummary(result)).toContain("1 left archived (not on the list)");
    await service.syncMailchimpMember(memberId);
    expect(contacts.get(OLD)).toBe("archived");
    // Harbour did not put it on the list, so it holds no evidence that it did.
    expect((await rows()).filter((r) => r.email === OLD).map((r) => r.theirs)).toEqual([false]);
    const [addOn] = await db.select().from(schema.extensionSettings);
    expect(addOn!.lastError).toBeNull();
  });

  it("keeps the old address while the new one is archived, and records nothing as added", async () => {
    contacts.set(NEW, "archived");
    await change();
    expect(await sync()).toMatchObject({ leftArchived: 1, failed: 0 });
    expect(contacts.get(NEW)).toBe("archived");
    expect(contacts.get(OLD)).toBe("subscribed");
    expect(archives()).toEqual([]);
    expect((await rows()).filter((r) => r.email === NEW).map((r) => r.theirs)).toEqual([false]);
    await sync();
    expect((await notes()).map((n) => n.body)).toEqual([`${leftOff(NEW)} Their former address ${OLD} is still on the list.`]);
  });

  const leftOff = (email: string) => `${email} is archived in Mailchimp, so the newsletter is not reaching it. Harbour has not put it back: they may have unsubscribed there. If they want it, restore the contact in Mailchimp.`;
  const yesterday = () => new Date(Date.now() - 86_400_000);
  const newsletter = async (on: boolean) => (await import("../../src/services/email-prefs.js")).setOwnMarketing({ id: memberId, role: "member" }, true, { newsletter: on });
  const yesOn = (at: Date | null) => db.update(schema.members).set({ newsletterOptInAt: at }).where(eq(schema.members.id, memberId));
  const me = async () => (await db.select().from(schema.members).where(eq(schema.members.id, memberId)))[0]!;
  const row = async (email = OLD) => (await rows()).find((r) => r.email === email);
  const suppress = (reason: "manual" | "complaint") => db.insert(schema.emailSuppressions).values({ email: OLD, reason });
  const prefsService = () => import("../../src/services/email-prefs.js");
  const syncService = () => import("../../src/services/mailchimp-sync.js");
  /** Archived by somebody else, last changed now. */
  const archivedThere = (at: string | null = new Date().toISOString()) => {
    contacts.set(OLD, "archived");
    if (at) changed.set(OLD, at);
  };

  it("puts back a contact Harbour archived itself: Newsletter off, then on", async () => {
    await newsletter(false);
    expect(contacts.get(OLD)).toBe("archived");
    await newsletter(true);
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
    expect(await notes()).toEqual([]);
    // The contact was already there, so it is no evidence of whose it is.
    expect(await row()).toMatchObject({ harbourArchivedSubscribed: false, theirs: false });
    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, memberId));
    expect(m!.newsletterOptInAt).not.toBeNull();
  });

  it("leaves off one who had unsubscribed in Mailchimp before Harbour archived it, on an older yes", async () => {
    await yesOn(yesterday());
    contacts.set(OLD, "unsubscribed");
    // Archived by Harbour for the do-not-email list, then taken off the list.
    await db.insert(schema.emailSuppressions).values({ email: OLD, reason: "manual" });
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
    await db.delete(schema.emailSuppressions);
    await sync();
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
    expect((await notes()).map((n) => n.body)).toEqual([leftOff(OLD)]);
  });

  it("puts back on a yes later than Mailchimp's last change", async () => {
    archivedThere(yesterday().toISOString());
    await yesOn(new Date());
    expect(await sync()).toMatchObject({ synced: 2, leftArchived: 0 });
    expect(contacts.get(OLD)).toBe("subscribed");
  });

  it.each([
    ["an older yes", new Date().toISOString()],
    ["no last_changed", null],
    ["an unreadable last_changed", "soon"],
  ])("leaves off with %s", async (_case, lastChanged) => {
    archivedThere(lastChanged);
    await yesOn(yesterday());
    expect(await sync()).toMatchObject({ leftArchived: 1 });
    expect(contacts.get(OLD)).toBe("archived");
  });

  const everything = { newsletter: true, events: true, announcements: true };
  it.each([
    ["the welcome step, boxes as drawn", async () => (await prefsService()).setOnboardingMarketing({ id: memberId, role: "member" }, true, everything)],
    ["an unchanged save with no consent date", async () => (await prefsService()).setOwnMarketing({ id: memberId, role: "member" }, true, everything)],
  ])("does not count %s as a newer yes", async (_case, save) => {
    archivedThere(yesterday().toISOString());
    await save();
    await sync();
    expect((await me()).newsletterOptInAt).toBeNull();
    // The consent record is as before.
    expect((await me()).marketingOptInAt).not.toBeNull();
    expect(contacts.get(OLD)).toBe("archived");
  });

  it("counts the welcome step when they tick the box themselves", async () => {
    await db.update(schema.members).set({ marketingOptIn: false }).where(eq(schema.members.id, memberId));
    archivedThere(yesterday().toISOString());
    await (await prefsService()).setOnboardingMarketing({ id: memberId, role: "member" }, true, everything);
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
    // Harbour did not create the contact.
    expect((await row())!.theirs).toBe(false);
  });

  it("keeps its own archive time as a floor, whatever Mailchimp says", async () => {
    await yesOn(yesterday());
    contacts.set(OLD, "unsubscribed");
    await suppress("manual");
    await sync();
    // As if archiving had not moved `last_changed`.
    changed.set(OLD, new Date(Date.now() - 2 * 86_400_000).toISOString());
    await db.delete(schema.emailSuppressions);
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
  });

  const twoDaysAgo = () => new Date(Date.now() - 2 * 86_400_000).toISOString();
  const staffChanged = () => db.insert(schema.auditLog).values({ actorLabel: "office", action: "member.email_changed", subjectId: memberId, createdAt: new Date(Date.now() - 3_600_000) });
  it.each([
    ["an address neither proved theirs nor older than their yes", "archived", false, true],
    ["a proved address they have had since before their yes", "subscribed", true, false],
    ["an address staff set after their yes, though since proved", "archived", true, true],
  ])("on %s, leaves the contact %s", async (_case, status, proved, changedSince) => {
    await db.delete(schema.auditLog);
    archivedThere(twoDaysAgo());
    await yesOn(yesterday());
    if (changedSince) await staffChanged();
    if (proved) await prove(memberId);
    await sync();
    expect(contacts.get(OLD)).toBe(status);
  });

  it("does not bring the new address back on a yes given before a confirm link moved them there", async () => {
    contacts.set(NEW, "archived");
    changed.set(NEW, twoDaysAgo());
    await yesOn(yesterday());
    await (await confirmLink())();
    await sync();
    expect(contacts.get(NEW)).toBe("archived");
  });

  it("does not bring a contact back on a yes a merge carried from another address", async () => {
    archivedThere(twoDaysAgo());
    const other = await add({ email: "other@example.org", marketingOptIn: true, newsletterOptInAt: yesterday() });
    await merge(memberId, other.id);
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
  });

  it("counts one Mailchimp will not take back as left archived, not as a failure", async () => {
    compliance = true;
    archivedThere(yesterday().toISOString());
    await yesOn(new Date());
    expect(await sync()).toMatchObject({ leftArchived: 1, failed: 0 });
    expect((await notes()).map((n) => n.body)).toEqual([leftOff(OLD)]);
    const [addOn] = await db.select().from(schema.extensionSettings);
    expect(addOn!.lastError).toBeNull();
  });

  it("leaves a refused one alone until a later yes", async () => {
    compliance = true;
    archivedThere(yesterday().toISOString());
    await yesOn(new Date());
    await sync();
    compliance = false;
    calls = [];
    expect(await sync()).toMatchObject({ leftArchived: 1, failed: 0 });
    expect(calls).not.toContain(`PUT ${OLD}`);
    await yesOn(new Date());
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
    expect((await row())!.reviveRefusedAt).toBeNull();
  });

  /** A signed-out join at OLD, paid: the card is proved, the address is not. */
  const paidJoin = async () => {
    await db.delete(schema.auditLog);
    await db.update(schema.members).set({ marketingOptInSource: "join:unproven" }).where(eq(schema.members.id, memberId));
    archivedThere(yesterday().toISOString());
    await (await prefsService()).setJoinMarketing(memberId, true, new Date(), new Date());
  };

  it("keeps a paid signed-out join off until the emailed link is used", async () => {
    await paidJoin();
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
    await prove(memberId);
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
  });

  it.each([
    ["somebody", async () => {}],
    ["a join not yet proved", paidJoin],
  ])("lets %s left archived sign up again on the public form", async (_who, arrange) => {
    await arrange();
    const list = await import("../../src/services/mailing-list.js");
    const signUp = () => list.subscribeToMailingList({ email: OLD, firstName: "Jane", lastName: "Hollis", source: "mailing-list:home" });
    // On the list already, so nothing to confirm.
    if (contacts.get(OLD) === "subscribed") await signUp();
    expect(sent).toHaveLength(0);
    if (contacts.get(OLD) === "subscribed") archivedThere();
    await sync();
    await signUp();
    expect(sent).toHaveLength(1);
    const token = /\/subscribe\/([^\s"<]+)/.exec(sent[0]!.text)![1]!;
    expect(await list.confirmMailingListSignup(token)).toEqual({ ok: true });
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
    expect(await notes()).toEqual([]);
  });

  it("never PATCHes an archived contact when the audience cannot be listed", async () => {
    contacts.set(OLD, "archived");
    listingDown = true;
    expect(await sync()).toMatchObject({ leftArchived: 1 });
    await (await syncService()).syncMailchimpMember(memberId);
    expect(calls).not.toContain(`PATCH ${OLD}`);
  });

  it("does not count an unsubscribed contact as synced", async () => {
    contacts.set(OLD, "unsubscribed");
    // The office admin alone.
    expect(await sync()).toMatchObject({ synced: 1, leftArchived: 0, failed: 0 });
  });

  it("notes a person left archived without taking another's evidence about the address", async () => {
    const other = await add({ email: "someone@example.org" });
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId: other.id, audienceId: "office", email: OLD, theirs: true });
    archivedThere();
    await (await syncService()).syncMailchimpMember(memberId);
    await (await syncService()).syncMailchimpMember(memberId);
    expect(await row()).toMatchObject({ memberId: other.id, theirs: true, leftOffNoteId: null });
    expect(await notes()).toHaveLength(1);
  });

  it("drops the claim on an archive when the contact was not subscribed at a later one", async () => {
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: OLD, harbourArchivedAt: yesterday(), harbourArchivedSubscribed: true });
    contacts.set(OLD, "unsubscribed");
    await newsletter(false);
    expect((await row())!.harbourArchivedSubscribed).toBe(false);
  });

  it("keeps an archive made after the listing was read", async () => {
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: OLD });
    onListing = async () => {
      onListing = null;
      await db.update(schema.mailchimpFormerAddresses).set({ harbourArchivedAt: new Date(Date.now() + 1000), harbourArchivedSubscribed: true });
    };
    await sync();
    expect((await row())!.harbourArchivedSubscribed).toBe(true);
  });

  it("does not count people left archived as new contacts", async () => {
    for (let i = 0; i < 101; i++) {
      const email = `gone${i}@example.org`;
      await add({ email, marketingOptIn: true });
      contacts.set(email, "archived");
    }
    expect(await sync()).toMatchObject({ skipped: false, leftArchived: 101, failed: 0 });
  });

  // A complaint, swept; then lifted and/or followed by their own yes.
  it.each([
    ["the entry is lifted and nothing else", true, false, "archived"],
    ["a later yes, the complaint still standing", false, true, "archived"],
    ["a later yes and the entry lifted", true, true, "subscribed"],
  ])("after a spam complaint, %s: %s / %s gives %s", async (_case, lifted, yes, status) => {
    await suppress("complaint");
    await sync();
    if (yes) {
      await newsletter(false);
      await newsletter(true);
    }
    if (lifted) await db.delete(schema.emailSuppressions);
    await sync();
    expect(contacts.get(OLD)).toBe(status);
  });

  it("asks for a yes after the complaint when the contact was already archived", async () => {
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: OLD, harbourArchivedSubscribed: true });
    archivedThere(new Date(Date.now() - 3 * 86_400_000).toISOString());
    await yesOn(new Date(Date.now() - 2 * 86_400_000));
    await suppress("complaint");
    await sync();
    await db.delete(schema.emailSuppressions);
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
  });

  it("does not carry a complaint to another person at the address", async () => {
    const other = await add({ email: "someone@example.org" });
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId: other.id, audienceId: "office", email: OLD, complained: true, harbourArchivedAt: yesterday() });
    archivedThere(yesterday().toISOString());
    await yesOn(new Date());
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
    expect((await row())!.complained).toBe(false);
  });

  it("does not put a contact back on a staff opt-in, even one Harbour archived", async () => {
    const prefs = await import("../../src/services/email-prefs.js");
    await prefs.setMemberMarketingMaster(admin, memberId, false);
    await prefs.setMemberMarketingMaster(admin, memberId, true);
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
  });

  it("puts back an address it archived as a former one, once corrected back to", async () => {
    contacts.delete(NEW);
    await change(TYPO);
    await sync();
    expect(contacts.get(OLD)).toBe("archived");
    await change(OLD);
    await sync();
    expect(contacts.get(OLD)).toBe("subscribed");
  });

  it("forgets that it archived an address once the person moves off it", async () => {
    await newsletter(false);
    await change();
    expect((await row())!.harbourArchivedSubscribed).toBe(false);
  });

  it("takes the note away once the office restores the contact", async () => {
    archivedThere();
    await yesOn(yesterday());
    await sync();
    expect(await notes()).toHaveLength(1);
    contacts.set(OLD, "subscribed");
    await sync();
    expect(await notes()).toEqual([]);
  });

  it("can revive an archived contact with its tags and merge fields kept", async () => {
    contacts.set(OLD, "archived");
    Object.assign(keep(OLD), { tags: ["Office tag"], merge: { FNAME: "Jane" } });
    const { reviveMember } = await import("../../src/services/mailchimp.js");
    expect(await reviveMember("office", OLD)).toEqual({ ok: true, status: "subscribed" });
    expect(contacts.get(OLD)).toBe("subscribed");
    expect(kept.get(OLD)).toEqual({ tags: ["Office tag"], merge: { FNAME: "Jane" } });
  });

  it("never archives the old address before the new one is on the list", async () => {
    contacts.delete(NEW);
    down = ["PUT"];
    await change();
    await night();
    expect(archives()).toEqual([]);
    down = [];
    await night();
    expect(archives()).toEqual([`DELETE ${OLD}`]);
  });

  it("stops the night before archiving more than 50 former addresses, and says so", async () => {
    for (let i = 0; i < 51; i++) {
      contacts.set(`gone${i}@example.org`, "subscribed");
      await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: `gone${i}@example.org`, theirs: true });
    }
    await night();
    expect(archives()).toEqual([]);
    const [settings] = await db.select().from(schema.extensionSettings);
    expect(settings!.lastError).toContain("would archive 51");
  });

  it("moves nobody on a night that stops at 50", async () => {
    contacts.delete(NEW);
    await neverAsk();
    for (let i = 0; i < 51; i++) {
      contacts.set(`gone${i}@example.org`, "subscribed");
      await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: `gone${i}@example.org`, theirs: true });
    }
    await night();
    expect([contacts.has(NEW), archives()]).toEqual([false, []]);
  });

  // A record on the list, merged into one that has said yes, no, or nothing.
  it.each([
    ["said yes", { marketingOptIn: true }, 1],
    ["said no", { marketingOptIn: false, unsubscribedAt: new Date() }, 1],
    ["never been asked", { marketingOptIn: false }, 0],
  ])("merging into a record that has %s", async (_name, kept, archivedNow) => {
    if (!("marketingOptInAt" in kept) && archivedNow === 0) contacts.delete(NEW);
    const keep = await add(kept);
    await merge(keep.id, memberId);
    expect(archives()).toHaveLength(archivedNow);
  });

  it.each([
    ["a record never asked takes the subscription", {}, ["archived", "subscribed"]],
    ["one that said no does not", { unsubscribedAt: new Date() }, ["archived", undefined]],
  ])("in a merge, %s", async (_name, said, listed) => {
    contacts.delete(NEW);
    await neverAsk();
    const keep = await add({ marketingOptIn: false, ...said });
    await merge(keep.id, memberId);
    await prove(keep.id);
    await night();
    expect([contacts.get(OLD), contacts.get(NEW)]).toEqual(listed);
  });

  it("in a merge, a carried yes retires the old address once the kept one is added", async () => {
    contacts.delete(NEW);
    await db.update(schema.members).set({ marketingOptInAt: yesterday(), marketingOptInSource: "account:email-preferences" }).where(eq(schema.members.id, memberId));
    const keep = await add({ marketingOptIn: false });
    await merge(keep.id, memberId);
    expect([contacts.get(OLD), contacts.get(NEW)]).toEqual(["subscribed", undefined]);
    await night();
    expect([contacts.get(OLD), contacts.get(NEW)]).toEqual(["archived", "subscribed"]);
  });

  it("moves addresses still waiting with a merged record, and tries them for the record kept", async () => {
    down = ["DELETE"];
    await change();
    await prove(memberId);
    const keep = await add({ email: "jane@third.example", marketingOptIn: true });
    await merge(keep.id, memberId);
    expect((await rows()).map((r) => r.memberId)).toEqual([keep.id, keep.id]);
    down = [];
    await night();
    expect(contacts.get(OLD)).toBe("archived");
    expect(contacts.get(NEW)).toBe("archived");
  });

  it.each([
    ["the audience answers", true, 0],
    ["the audience is not there", false, 1],
  ])("takes a contact Mailchimp does not hold as done only if %s", async (_name, there, waiting) => {
    contacts.delete(OLD);
    await db.update(schema.members).set({ marketingOptIn: false, unsubscribedAt: new Date() }).where(eq(schema.members.id, memberId));
    audienceThere = there;
    await change();
    expect(await pending()).toHaveLength(waiting);
  });

  it("keeps trying each night, and says nothing when the third works", async () => {
    down = ["DELETE"];
    await members.updateMember(viaKey, memberId, { email: NEW });
    await night(1);
    await night(2);
    expect(await pending()).toEqual([OLD]);
    down = [];
    await night(3);
    expect(archives()).toHaveLength(4);
    expect([await pending(), await notes()]).toEqual([[], []]);
    expect(sent.filter((s) => s.to === OLD)).toHaveLength(1);
  });

  it("writes one note after a week of failures, and takes it away once it works", async () => {
    down = ["DELETE"];
    await change();
    await night(6);
    expect(await notes()).toEqual([]);
    await night(8);
    await night(9);
    expect(await notes()).toMatchObject([{ author: "Mailchimp", body: expect.stringContaining(OLD) }]);
    down = [];
    await night(10);
    expect([await pending(), await notes()]).toEqual([[], []]);
  });

  it("leaves an address somebody else has taken meanwhile", async () => {
    down = ["DELETE"];
    await change();
    await add({ email: OLD, marketingOptIn: true, firstName: "New", lastName: "Holder" });
    down = [];
    calls = [];
    await night(8);
    expect(archives()).toEqual([]);
    expect([await pending(), await notes()]).toEqual([[], []]);
  });

  it("leaves an address changed back to while it was waiting", async () => {
    contacts.delete(NEW);
    down = ["DELETE"];
    await change();
    await change(OLD);
    down = [];
    calls = [];
    await night(1);
    expect(archives()).not.toContain(`DELETE ${OLD}`);
    expect(await notes()).toEqual([]);
  });

  it.each([
    ["is still archived", null, true],
    ["somebody has joined with again", "subscribed", false],
  ])("erasing after a change deletes a former address that %s", async (_name, rejoined, deleted) => {
    await change();
    if (rejoined) contacts.set(OLD, rejoined);
    calls = [];
    expect(await erase()).toEqual({ byHand: [], check: deleted ? [] : [OLD] });
    expect(erasures()).toEqual(deleted ? [NEW, OLD].sort() : [NEW]);
    expect(await rows()).toEqual([]);
  });

  it("erasing leaves a former address another person holds", async () => {
    await change();
    await add({ email: OLD, firstName: "New", lastName: "Holder" });
    calls = [];
    await erase();
    expect(erasures()).toEqual([NEW]);
  });

  it("puts former addresses in the person's export", async () => {
    await change();
    const { exportMemberRecord } = await import("../../src/services/member-export.js");
    const data = JSON.parse((await exportMemberRecord(admin, memberId))!.json) as { formerMailingListAddresses: { email: string }[] };
    expect(data.formerMailingListAddresses.map((f) => f.email)).toEqual([OLD]);
  });

  it("lets an agent merge away a record with only its own address listed, not one with a former address", async () => {
    const { assertMerge } = await import("../../src/services/agent-people-changes.js");
    const keep = await add({ email: "jane@third.example" });
    await db.delete(schema.auditLog);
    const ask = () => assertMerge(admin, memberId, { keep_id: keep.id });
    await db.insert(schema.mailchimpFormerAddresses).values({ memberId, audienceId: "office", email: OLD, theirs: true });
    await expect(ask()).resolves.toBeTruthy();
    await db.update(schema.members).set({ email: NEW }).where(eq(schema.members.id, memberId));
    await expect(ask()).rejects.toThrow("has a former email address recorded");
  });

  // The address moving between the read and the write refuses the change.
  it.each(["staff edit", "confirmation link"])("records nothing when the address moved under a %s", async (how) => {
    const mailingList = await import("../../src/services/mailchimp-sync.js");
    const confirm = how === "staff edit" ? null : await confirmLink();
    vi.spyOn(mailingList, "formerAddressAudience").mockImplementationOnce(async () => {
      await db.update(schema.members).set({ email: "moved@example.org" }).where(eq(schema.members.id, memberId));
      return "office";
    });
    if (!confirm) await expect(change()).rejects.toThrow("The sign-in email changed");
    else expect(await confirm()).toEqual({ state: "invalid" });
    expect(await rows()).toEqual([]);
  });

  it.each(["off", "not set up"])("records a change while Mailchimp is %s, and archives it once on", async (how) => {
    if (how === "off") await db.update(schema.extensionSettings).set({ enabled: false });
    else vi.stubEnv("MAILCHIMP_API_KEY", "");
    await change();
    await night(8);
    expect(calls).toEqual([]);
    expect([await pending(), await notes()]).toEqual([[OLD], []]);
    await db.update(schema.extensionSettings).set({ enabled: true });
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    await night(9);
    expect(archives()).toEqual([`DELETE ${OLD}`]);
  });

  it("records nothing with no audience ever set", async () => {
    await db.update(schema.extensionSettings).set({ settings: {} });
    await change();
    expect([await rows(), calls]).toEqual([[], []]);
  });

  it("leaves the live audience alone outside production", async () => {
    const { LIVE_AUDIENCE_ID } = await import("../../src/services/mailchimp-sync.js");
    await db.update(schema.extensionSettings).set({ settings: { audienceId: LIVE_AUDIENCE_ID } });
    await change();
    expect(calls).toEqual([]);
    expect(await pending()).toEqual([OLD]);
  });
});

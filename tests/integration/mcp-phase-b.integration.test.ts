import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Scheduled emails are queued, never sent, here.
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueScheduledEmail: async () => undefined };
});

// The superadmins' alerts, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

const hasDb = await testDbAvailable();

/** The hold's facts carry each of these: the domains, amounts, names and dates,
 *  not the sentence around them, which is copy. */
const carries = (facts: string | null | undefined, ...parts: string[]) => {
  for (const p of parts) expect(facts, p).toContain(p);
};

// PHASE B OF THE AGENT TOOLS (services/agent-changes.ts), through the real
// middleware as an agent reaches them. Each change: refused where the role or
// the key lacks it; held, and made only once the owner allows it and the same
// call comes back; voided by a change in between; audited via the key.
describe.skipIf(!hasDb)("MCP phase B tools (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const sec = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  const AISHA = "00000000-0000-0000-0000-00000000a15a";
  type Staff = typeof boss | typeof sec | typeof jed | typeof ed | typeof web;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, boss2, sec, jed, ed, web];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: AISHA, email: "aisha@example.com", firstName: "Aisha", lastName: "Khan" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  /** A key named "Claude", given everything the owner's role allows, or `grants`. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: grants ?? all });
  };

  const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
  type ToolAnswer = { isError: boolean; text: string; json: () => Record<string, unknown> };
  async function call(secret: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text, json: () => JSON.parse(text) as Record<string, unknown> };
  }

  /** What each superadmins' alert said, in order. */
  const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));

  // 🛑 A JOURNAL ADMIN'S KEY DOES WHAT A JOURNAL ADMIN DOES BY HAND on the
  // journal's own pages (Journal → Pages), and nothing on any other page.
  describe("the journal's pages, through a Journal admin's key", () => {
    const WORDS = { title: "Contributors", heading: "Information for contributors", description: "", body: "<p>Send us your paper.</p>" };
    let journalPage: string;
    let otherPage: string;
    beforeEach(async () => {
      const [j] = await db.insert(schema.sitePages).values({ slug: "journal/for-contributors", draft: WORDS, published: WORDS, publishedAt: new Date() }).returning();
      const [o] = await db.insert(schema.sitePages).values({ slug: "contact", draft: { ...WORDS, heading: "Contact us" }, published: { ...WORDS, heading: "Contact us" }, publishedAt: new Date() }).returning();
      journalPage = j!.id;
      otherPage = o!.id;
    });

    it("finds, reads, changes and takes off a journal page, and links to it under Journal", async () => {
      const made = await keyFor(jed);
      const found = await call(made.secret, "find_pages", { query: "contributors" });
      expect(found.isError, found.text).toBe(false);
      expect((found.json().pages as { id: string }[]).map((p) => p.id)).toEqual([journalPage]);
      const read = await call(made.secret, "get_page", { page_id: journalPage });
      expect(read.isError, read.text).toBe(false);
      expect(read.json().harbour_link).toContain(`/admin/journal/pages/${journalPage}`);
      const changed = await call(made.secret, "change_live_page", { page_id: journalPage, body: "<p>Send us your paper by March.</p>" });
      expect(changed.isError, changed.text).toBe(false);
      expect((await call(made.secret, "page_versions", { page_id: journalPage })).isError).toBe(false);
      expect((await call(made.secret, "page_links_here", { page_id: journalPage })).isError).toBe(false);
      const off = await call(made.secret, "unpublish_page", { page_id: journalPage });
      expect(off.isError, off.text).toBe(false);
    });

    it("refuses the Journal admin's key every other page, and the Website editor's key a change to a journal page", async () => {
      const mine = await keyFor(jed);
      expect((await call(mine.secret, "get_page", { page_id: otherPage })).isError).toBe(true);
      expect((await call(mine.secret, "change_live_page", { page_id: otherPage, body: "<p>Hello.</p>" })).isError).toBe(true);
      const theirs = await keyFor(web);
      expect((await call(theirs.secret, "get_page", { page_id: journalPage })).isError).toBe(false);
      expect((await call(theirs.secret, "change_live_page", { page_id: journalPage, body: "<p>Hello.</p>" })).isError).toBe(true);
    });
  });

  describe("a live page's words (#23)", () => {
    const CONTACT = { title: "Contact", heading: "Contact us", description: "", body: "<p>The office is open on weekdays.</p>" };
    let pageId: string;
    beforeEach(async () => {
      const [p] = await db.insert(schema.sitePages).values({ slug: "contact", draft: CONTACT, published: CONTACT, publishedAt: new Date() }).returning();
      pageId = p!.id;
    });
    const page = async () => (await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, pageId)))[0]!;
    const CLOSED = "<p>The office is open on weekdays. We are closed from 23 December to 4 January.</p>";
    it("changes the page at once, as a version, audited via the key", async () => {
      const made = await keyFor(web);
      const done = await call(made.secret, "change_live_page", { page_id: pageId, body: CLOSED });
      expect(done.isError, done.text).toBe(false);
      expect((await page()).published).toMatchObject({ body: CLOSED, heading: "Contact us" });
      expect(await db.select().from(schema.sitePageVersions).where(eq(schema.sitePageVersions.pageId, pageId))).toHaveLength(1);
      expect((await audits("website.page_published"))[0]!.actorLabel).toContain("via key Claude");
    });

    it("pages find_pages with limit and offset, 20 by default, with the total", async () => {
      await db.insert(schema.sitePages).values(Array.from({ length: 24 }, (_, i) => ({ slug: `paged-${String(i).padStart(2, "0")}`, draft: CONTACT })));
      const made = await keyFor(web);
      const first = (await call(made.secret, "find_pages", { query: "paged" })).json() as { total: number; pages: { id: string }[] };
      expect(first.total).toBe(24);
      expect(first.pages).toHaveLength(20);
      const rest = (await call(made.secret, "find_pages", { query: "paged", offset: 20 })).json() as { pages: { id: string }[] };
      expect(rest.pages).toHaveLength(4);
      const all = (await call(made.secret, "find_pages", { query: "paged", limit: 100 })).json() as { pages: { id: string }[] };
      expect(new Set(all.pages.map((p) => p.id))).toEqual(new Set([...first.pages, ...rest.pages].map((p) => p.id)));
      expect((await call(made.secret, "find_pages", { limit: 101 })).isError).toBe(true);
    });

    it("points the homepage, made of named fields, to change_named_page", async () => {
      const made = await keyFor(web);
      const [home] = await db.insert(schema.sitePages).values({ slug: "", draft: CONTACT, published: CONTACT, publishedAt: new Date() }).returning();
      const r = await call(made.secret, "change_live_page", { page_id: home!.id, description: "Other." });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("This page is made of named fields: change it with change_named_page.");
    });

    it("refuses a key without Website at Edit, and a key whose owner's role has no Website", async () => {
      const viewOnly = await keyFor(web, { website: "read" });
      expect((await call(viewOnly.secret, "change_live_page", { page_id: pageId, body: CLOSED })).isError).toBe(true);
      const noRole = await keyFor(ed);
      expect((await call(noRole.secret, "change_live_page", { page_id: pageId, body: CLOSED })).isError).toBe(true);
      expect((await page()).published).toMatchObject({ body: CONTACT.body });
    });

    describe("in several places", () => {
      const para = (i: number, host: string) => `<p>Reading ${i} is a long paragraph about the book and why the group chose it this term. <a href="https://${host}/book${i}">Buy it</a></p>`;
      const paras = (hosts: string[]) => hosts.map((h, i) => para(i, h)).join("\n");
      const live = paras(Array(12).fill("amazon.co.uk"));
      const fixed = (n: number) => paras(Array.from({ length: 12 }, (_, i) => (i < n ? "bookshop.org" : "amazon.co.uk")));
      beforeEach(async () => {
        const page12 = { ...CONTACT, body: live };
        await db.update(schema.sitePages).set({ draft: page12, published: page12 }).where(eq(schema.sitePages.id, pageId));
      });

      it("refuses eleven places naming the limit of ten, and one place over 400 characters, pointing at Harbour and never at a draft", async () => {
        const made = await keyFor(web);
        const eleven = await call(made.secret, "change_live_page", { page_id: pageId, body: fixed(11) });
        expect(eleven.isError).toBe(true);
        expect(eleven.text).toContain("changes the page in 11 places, and one change may make at most 10");
        expect(eleven.text).toContain(`Split it into smaller changes, or change it in Harbour: `);
        expect(eleven.text).toContain(`/admin/website/pages/${pageId}`);
        expect(eleven.text).not.toContain("update_page_draft");

        const long = await call(made.secret, "change_live_page", { page_id: pageId, body: live.replace("</p>", ` ${"A long new sentence here. ".repeat(20)}</p>`) });
        expect(long.isError).toBe(true);
        expect(long.text).toContain("changes too much of the body in one place");
        expect(long.text).toContain("One place may change at most 400 characters, counting the words it touches");
        expect(long.text).not.toContain("update_page_draft");
        // An insertion that replaces nothing still says where it goes.
        const inserted = await call(made.secret, "change_live_page", { page_id: pageId, body: live.replace("Reading 3 is", `Reading 3 ${"newly added words ".repeat(25)}is`) });
        expect(inserted.isError).toBe(true);
        expect(inserted.text).toMatch(/It adds [\d,]+ characters at \{"untrusted_member_text":"….*Reading 3/);
      });
    });

    it("refuses, before it runs, new words with a hidden character", async () => {
      const made = await keyFor(web);
      for (const args of [{ heading: "Contact \u202eus" }, { body: "<p>The office is open on weekdays.&#x202e;</p>" }, { description: "Write\u200b to us any time." }]) {
        const refused = await call(made.secret, "change_live_page", { page_id: pageId, ...args });
        expect(refused.isError, JSON.stringify(args)).toBe(true);
        expect(refused.text).toContain("hidden character");
      }
    });
  });

  describe("an author's name (#21)", () => {
    let authorId: string;
    beforeEach(async () => {
      const [iss] = await db.insert(schema.journalIssues).values({ slug: "ea-36-2", volume: 36, number: 2 }).returning();
      const [a] = await db.insert(schema.journalAuthors).values({ name: "Siobhan Card", sourceRef: "name:siobhan-card" }).returning();
      authorId = a!.id;
      const arts = await db
        .insert(schema.journalArticles)
        .values([
          { title: "Being towards", slug: "being-towards", issueId: iss!.id, doi: "10.1/x1", doiStatus: "registered" },
          { title: "Anxiety and care", slug: "anxiety-and-care", issueId: iss!.id, doi: "10.1/x2", doiStatus: "stale" },
        ])
        .returning();
      await db.insert(schema.articleAuthors).values(arts.map((r) => ({ articleId: r.id, authorId, position: 0 })));
    });
    const author = async () => (await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, authorId)))[0]!;
    const FIX = { name: "Siobhan Card", new_name: "Siobhán Caird" };
    it("renames at once, audited via the key", async () => {
      const made = await keyFor(jed);
      const done = await call(made.secret, "rename_journal_author", FIX);
      expect(done.isError, done.text).toBe(false);
      expect((await author()).name).toBe("Siobhán Caird");
      expect((await audits("journal.author_renamed"))[0]!.actorLabel).toContain("via key Claude");
    });

    it("refuses a role without the Journal", async () => {
      const noRole = await keyFor(web);
      expect((await call(noRole.secret, "rename_journal_author", FIX)).isError).toBe(true);
    });
  });

  describe("a system email's wording (#13)", () => {
    it("is Harbour's alone: refused in one line naming where", async () => {
      const made = await keyFor(boss);
      const r = await call(made.secret, "change_system_email", { email_key: "membership-renewal-due", subject: "Renew now" });
      expect(r).toMatchObject({ isError: true, text: "Harbour keeps this to itself: an agent can't change the wording of the emails Harbour sends by itself. Do it in Harbour, signed in: Emails, System emails." });
      expect(await db.select().from(schema.systemEmailOverrides)).toEqual([]);
    });
  });

  describe("an issue's submissions deadline (#22)", () => {
    let issueId: string;
    beforeEach(async () => {
      await db.insert(schema.savedViews).values({ name: "Active members", scope: "system", filter: { categories: ["member"], status: "Active" }, position: 1 });
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning();
      const [m] = await db.insert(schema.members).values({ email: "ada@example.org", firstName: "Ada", lastName: "A", marketingOptIn: true }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", renewalType: "auto" });
      const [iss] = await db.insert(schema.journalIssues).values({ slug: "ea-37-2", volume: 37, number: 2, publishedAt: new Date("2027-07-01T00:00:00Z") }).returning();
      issueId = iss!.id;
      const journal = await import("../../src/services/journal.js");
      await journal.updateIssue(jed, issueId, { submissionsCloseDate: "2027-02-01" });
    });
    const issue = async () => (await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.id, issueId)))[0]!;
    const MOVE = { volume: 37, number: 2, close_date: "2027-03-01" };
    it("moves the deadline and its calls at once, audited via the key", async () => {
      const made = await keyFor(jed);
      const calls = await db.select().from(schema.journalIssueCalls).where(eq(schema.journalIssueCalls.issueId, issueId));
      expect(calls.length).toBeGreaterThan(0);
      const done = await call(made.secret, "set_submissions_close", MOVE);
      expect(done.isError, done.text).toBe(false);
      expect((await issue()).submissionsCloseAt!.toISOString().slice(0, 10)).toBe("2027-03-01");
      const moved = await db.select().from(schema.journalIssueCalls).where(eq(schema.journalIssueCalls.issueId, issueId));
      for (const c of moved) expect(calls.find((x) => x.id === c.id)!.sendAt.getTime()).toBeLessThan(c.sendAt.getTime());
      expect((await audits("journal.submissions_close_changed"))[0]!.actorLabel).toContain("via key Claude");
    });

    it("refuses a role without the Journal", async () => {
      const noRole = await keyFor(sec);
      expect((await call(noRole.secret, "set_submissions_close", MOVE)).isError).toBe(true);
    });

    it("refuses a day that would move a call into the past", async () => {
      const made = await keyFor(jed);
      const { londonDayKey } = await import("../../src/lib/format.js");
      const soon = londonDayKey(new Date(Date.now() + 3 * 86_400_000));
      const refused = await call(made.secret, "set_submissions_close", { ...MOVE, close_date: soon });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("which has passed");
    });

    it("🛑 keeps to Harbour a day that would move a call to within 24 hours; one a day further runs", async () => {
      const made = await keyFor(jed);
      const { londonDayKey, shiftDayKey } = await import("../../src/lib/format.js");
      const { issueCallMoves } = await import("../../src/services/journal-calls.js");
      const DAY = 86_400_000;
      // The closing day that brings the earliest call within the day ahead, and the first that leaves every call further off.
      const today = londonDayKey(new Date());
      const days = Array.from({ length: 200 }, (_, i) => shiftDayKey(today, i));
      const earliest = async (d: string) => Math.min(...(await issueCallMoves(issueId, d)).map((m) => m.to!.getTime()));
      let soon: string | undefined;
      let later: string | undefined;
      for (const d of days) {
        const at = await earliest(d);
        if (!soon && at > Date.now() && at < Date.now() + DAY) soon = d;
        if (at > Date.now() + DAY) {
          later = d;
          break;
        }
      }
      expect(soon, "a day bringing a call within 24 hours").toBeDefined();
      const refused = await call(made.secret, "set_submissions_close", { ...MOVE, close_date: soon });
      expect(refused.text).toMatch(/^Harbour keeps this to itself: an agent can't have Harbour send an email within 24 hours\. Do it in Harbour, signed in: Journal, on the issue\.$/);
      expect(JSON.parse((await call(made.secret, "set_submissions_close", { ...MOVE, close_date: soon, dry_run: true })).text)).toMatchObject({ harbours_alone: true });
      const ran = await call(made.secret, "set_submissions_close", { ...MOVE, close_date: later });
      expect(ran.isError, ran.text).toBe(false);
    });
  });

  describe("🛑 an issue's FIRST deadline creates the default calls", () => {
    let issueId: string;
    beforeEach(async () => {
      await db.insert(schema.savedViews).values({ name: "Active members", scope: "system", filter: { categories: ["member"], status: "Active" }, position: 1 });
      const [iss] = await db.insert(schema.journalIssues).values({ slug: "ea-38-1", volume: 38, number: 1 }).returning();
      issueId = iss!.id;
    });
    const FIRST = { volume: 38, number: 1 };
    const calls = async () => db.select().from(schema.journalIssueCalls).where(eq(schema.journalIssueCalls.issueId, issueId));

    it("keeps to Harbour a deadline whose default call would go within 24 hours; one whose calls all go later runs", async () => {
      const made = await keyFor(jed);
      const { londonDayKey, shiftDayKey } = await import("../../src/lib/format.js");
      const { issueCallSeeds } = await import("../../src/services/journal-calls.js");
      const DAY = 86_400_000;
      // The deadline that brings a default call within the day ahead, and the first whose calls are all further off.
      const today = londonDayKey(new Date());
      let soon: string | undefined;
      let later: string | undefined;
      for (let i = 0; i < 200 && !later; i++) {
        const d = shiftDayKey(today, i);
        const at = await issueCallSeeds(issueId, d);
        if (!soon && at.some((t) => t.getTime() < Date.now() + DAY)) soon = d;
        if (soon && at.length > 0 && at.every((t) => t.getTime() > Date.now() + DAY)) later = d;
      }
      expect(soon, "a deadline creating a call within 24 hours").toBeDefined();
      expect(later, "a deadline whose calls are all later").toBeDefined();
      const refused = await call(made.secret, "set_submissions_close", { ...FIRST, close_date: soon });
      expect(refused.text).toMatch(/^Harbour keeps this to itself: an agent can't have Harbour send an email within 24 hours\. Do it in Harbour, signed in: Journal, on the issue\.$/);
      expect(JSON.parse((await call(made.secret, "set_submissions_close", { ...FIRST, close_date: soon, dry_run: true })).text)).toMatchObject({ harbours_alone: true });
      expect(await calls(), "nothing created").toEqual([]);
      const ran = await call(made.secret, "set_submissions_close", { ...FIRST, close_date: later });
      expect(ran.isError, ran.text).toBe(false);
      expect((await calls()).length).toBeGreaterThan(0);
    });
  });

  describe("a member's tier (#5)", () => {
    beforeEach(async () => {
      const tiers = await db
        .insert(schema.membershipTiers)
        .values([
          { slug: "student", name: "Student", pricePennies: 4000, billingInterval: "year", sortOrder: 1 },
          { slug: "uk-member", name: "UK member", pricePennies: 9500, billingInterval: "year", sortOrder: 2 },
          { slug: "life", name: "Life member", pricePennies: 0, billingInterval: null, sortOrder: 3 },
        ])
        .returning();
      await db.insert(schema.memberships).values({ memberId: AISHA, tierId: tiers[0]!.id, status: "active", renewalType: "manual", currentPeriodEnd: new Date("2027-05-03T00:00:00Z") });
    });
    const tierNow = async () =>
      (await db.select({ slug: schema.membershipTiers.slug }).from(schema.memberships).innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId)).where(eq(schema.memberships.memberId, AISHA)))[0]!.slug;
    const MOVE = { person_id: AISHA, tier: "UK member" };
    it("moves the tier at once, audited via the key", async () => {
      const made = await keyFor(sec);
      const done = await call(made.secret, "change_membership_tier", MOVE);
      expect(done.isError, done.text).toBe(false);
      expect(await tierNow()).toBe("uk-member");
      expect((await audits("member.tier_changed"))[0]!.actorLabel).toContain("via key Claude");
    });

    it("refuses a role without People at Edit, and a move to a tier with no fee", async () => {
      const noRole = await keyFor(jed);
      expect((await call(noRole.secret, "change_membership_tier", MOVE)).isError).toBe(true);
      const made = await keyFor(sec);
      const life = await call(made.secret, "change_membership_tier", { person_id: AISHA, tier: "Life member" });
      expect(life.isError).toBe(true);
      expect(life.text).toContain("no fee");
    });

    it("refuses a move off a tier with no fee, and an archived or erased person", async () => {
      const made = await keyFor(sec);
      const life = (await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "life")))[0]!;
      await db.update(schema.memberships).set({ tierId: life.id }).where(eq(schema.memberships.memberId, AISHA));
      const off = await call(made.secret, "change_membership_tier", MOVE);
      expect(off.isError).toBe(true);
      expect(off.text).toContain("off a tier with no fee");
      const student = (await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student")))[0]!;
      await db.update(schema.memberships).set({ tierId: student.id }).where(eq(schema.memberships.memberId, AISHA));
      await db.update(schema.members).set({ archivedAt: new Date() }).where(eq(schema.members.id, AISHA));
      expect((await call(made.secret, "change_membership_tier", MOVE)).text).toContain("archived");
      await db.update(schema.members).set({ archivedAt: null, deletedAt: new Date() }).where(eq(schema.members.id, AISHA));
      expect((await call(made.secret, "change_membership_tier", MOVE)).isError).toBe(true);
    });
  });
});

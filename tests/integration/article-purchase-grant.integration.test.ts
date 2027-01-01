import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 A PURCHASE IS NOT A SIGN-IN.
//
// A signed-out reader buys an article and Stripe's page asks for an email. The
// address is whatever they typed, so it proves nothing about who owns it.
// Signing the browser in from the success redirect (`/api/journal/purchase/claim`)
// would hand somebody else's account to anybody who paid with its address, and
// a NEW account to whoever typed an address that is not theirs, a record the
// address's owner would later pay into.
//
// The rule: the success page signs nobody in, ever. The browser that paid gets
// a grant to read the article or issue it bought, and nothing else
// (services/purchase-grant.ts). The account requires a password, which a
// first-time reader can set from the link in the purchase email.
//
// These drive the real route handlers against a real database. Nothing reaches
// Stripe (`checkout.sessions.retrieve` answers from the map below) or SES
// (`sendEmail` records what it was given).

const sessionsById = new Map<string, Record<string, unknown>>();
const sent: { to: string | string[]; text?: string; html?: string }[] = [];
/** What the next sends answer instead of leaving. */
let refusal: { ok: false; reason: "error"; cause: "rejected"; detail?: string } | { ok: true; id: string; withheld: true } | null = null;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        retrieve: async (id: string) => {
          const s = sessionsById.get(id);
          if (!s) throw new Error(`No such checkout.session: ${id}`);
          return s;
        },
      },
    };
  }
  return { default: FakeStripe };
});

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[]; text?: string; html?: string }) => {
      if (refusal) return refusal;
      sent.push(msg);
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

/** The payment-email retries the queue was given (a no-op under vitest). */
const queued: unknown[] = [];
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueuePaymentEmailRetry: async (retry: unknown) => void queued.push(retry) };
});

const hasDb = await testDbAvailable();

/** A browser's cookie jar, as the route handlers see it. */
function jar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const set: string[] = [];
  return {
    values,
    set,
    cookies: {
      get: (name: string) => (values.has(name) ? { value: values.get(name)! } : undefined),
      set: (name: string, value: string) => {
        set.push(name);
        values.set(name, value);
      },
      delete: () => {},
      has: (name: string) => values.has(name),
    },
  };
}

describe.skipIf(!hasDb)("a guest's journal purchase grants the purchase, never a sign-in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let journal: typeof import("../../src/services/journal.js");
  let grant: typeof import("../../src/services/purchase-grant.js");
  let claimRoute: typeof import("../../src/pages/api/journal/purchase/claim.js");
  let resetRoute: typeof import("../../src/pages/api/auth/reset-password.js");
  let loginRoute: typeof import("../../src/pages/api/auth/login.js");
  let galleyRoute: typeof import("../../src/pages/api/journal/galley/[id].js");
  let pdfRoute: typeof import("../../src/pages/api/journal/issues/[id]/pdf.js");
  let storage: typeof import("../../src/services/storage.js");
  let n = 0;
  let issueId: string;
  let articleId: string;
  let sameIssueArticleId: string;
  let otherArticleId: string;

  beforeAll(async () => {
    // Read at module scope by services/stripe.ts, so stubbed before the import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    journal = await import("../../src/services/journal.js");
    grant = await import("../../src/services/purchase-grant.js");
    claimRoute = await import("../../src/pages/api/journal/purchase/claim.js");
    resetRoute = await import("../../src/pages/api/auth/reset-password.js");
    loginRoute = await import("../../src/pages/api/auth/login.js");
    galleyRoute = await import("../../src/pages/api/journal/galley/[id].js");
    pdfRoute = await import("../../src/pages/api/journal/issues/[id]/pdf.js");
    storage = await import("../../src/services/storage.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sessionsById.clear();
    sent.length = 0;
    refusal = null;
    queued.length = 0;
    const published = new Date(Date.now() - 86_400_000);
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: published }).returning();
    const [other] = await db.insert(schema.journalIssues).values({ volume: 36, number: 1, title: "Existential Analysis", slug: "ea-36-1", publishedAt: published }).returning();
    const arts = await db
      .insert(schema.journalArticles)
      .values([
        { title: "Bought", slug: "bought", access: "paywall", issueId: issue!.id, publishedAt: published },
        { title: "Beside it", slug: "beside-it", access: "paywall", issueId: issue!.id, publishedAt: published },
        { title: "Elsewhere", slug: "elsewhere", access: "paywall", issueId: other!.id, publishedAt: published },
      ])
      .returning({ id: schema.journalArticles.id, slug: schema.journalArticles.slug });
    issueId = issue!.id;
    articleId = arts.find((a) => a.slug === "bought")!.id;
    sameIssueArticleId = arts.find((a) => a.slug === "beside-it")!.id;
    otherArticleId = arts.find((a) => a.slug === "elsewhere")!.id;
  });

  /** A guest's pending purchase, paid on Stripe's page with `email`. */
  async function paidGuest(email: string, what: "article" | "issue" | "donation" = "article"): Promise<{ sessionId: string; contributionId: string }> {
    const values =
      what === "article"
        ? { type: "article_purchase" as const, amountPennies: 800, metadata: { articleId } }
        : what === "issue"
          ? { type: "issue_purchase" as const, amountPennies: 2000, metadata: { issueId } }
          : { type: "donation" as const, amountPennies: 2500 };
    const [c] = await db
      .insert(schema.contributions)
      .values({ ...values, status: "pending", memberId: null })
      .returning({ id: schema.contributions.id });
    const sessionId = `cs_guest_${++n}`;
    sessionsById.set(sessionId, {
      id: sessionId,
      mode: "payment",
      payment_status: "paid",
      metadata: { contributionId: c!.id },
      payment_intent: `pi_guest_${n}`,
      amount_total: values.amountPennies,
      currency: "gbp",
      customer_details: { email, name: "Typed On Stripe" },
    });
    return { sessionId, contributionId: c!.id };
  }

  /** Open the success page in a signed-out browser holding `browser`'s cookies. */
  async function openSuccessPage(sessionId: string, browser = jar(), back = "/journal/bought", member: { id: string } | null = null) {
    const url = new URL(`http://localhost/api/journal/purchase/claim?back=${encodeURIComponent(back)}&session_id=${sessionId}`);
    const res = await claimRoute.GET({
      url,
      locals: member ? { member, actor: { id: member.id, role: "member" } } : {},
      cookies: browser.cookies,
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    return { res, browser };
  }

  const allSessions = () => db.select().from(schema.sessions);
  const reads = (browser: ReturnType<typeof jar>, art: string | null, iss: string | null) =>
    journal.hasReadAccess(null, art, iss, grant.purchaseGrantsFrom(browser.cookies));

  async function existing(email: string, role: "member" | "superadmin" = "member") {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Already", lastName: "Here" }).returning({ id: schema.members.id });
    if (role !== "member") await grantRoles(m!.id, [role]);
    return m!.id;
  }

  it("a brand-new email: the account is made, the browser is NOT signed in, and it reads the article", async () => {
    const { sessionId, contributionId } = await paidGuest("new-reader@example.org");

    const { res, browser } = await openSuccessPage(sessionId);

    expect(res.headers.get("location")).toBe("/journal/bought?purchased=1");
    expect(browser.set, "a purchase grant, and no session cookie").toEqual(["harbour_purchases"]);
    expect(await allSessions(), "no session row minted").toHaveLength(0);
    const [buyer] = await db.select().from(schema.members).where(eq(schema.members.email, "new-reader@example.org"));
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, contributionId));
    expect(c!.memberId).toBe(buyer!.id);
    expect(await reads(browser, articleId, issueId)).toBe(true);
  });

  it("an existing member keeps their welcome and reset links when a guest purchase attaches to their account", async () => {
    const owner = await existing("member@example.org");
    const expiresAt = new Date(Date.now() + 3_600_000);
    const links = await db.insert(schema.passwordResetTokens).values([
      { id: "held-welcome", memberId: owner, purpose: "welcome", expiresAt },
      { id: "held-reset", memberId: owner, purpose: "reset", expiresAt },
    ]).returning();
    const { sessionId, contributionId } = await paidGuest("member@example.org");

    const { res, browser } = await openSuccessPage(sessionId);

    expect(res.headers.get("location")).toBe("/journal/bought?purchased=1");
    expect(browser.set).toEqual(["harbour_purchases"]);
    expect(await allSessions()).toHaveLength(0);
    expect(await reads(browser, articleId, issueId)).toBe(true);
    const [c] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, contributionId));
    expect(c!.memberId).toBe(owner);
    const held = await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, owner));
    expect(held).toHaveLength(links.length);
    expect(held).toEqual(expect.arrayContaining(links));
    expect(sent.some((m) => /\/reset-password\//.test(`${m.text ?? ""}${m.html ?? ""}`))).toBe(false);
  });

  it("a returning reader who can sign in gets no password link with their purchase", async () => {
    const owner = await existing("returning-reader@example.org");
    const { hashPassword } = await import("../../src/services/auth.js");
    await db.insert(schema.authCredentials).values({ memberId: owner, type: "password", hashedPassword: hashPassword("a long enough passphrase 7") });
    const { sessionId } = await paidGuest("returning-reader@example.org", "issue");

    const { browser } = await openSuccessPage(sessionId);

    expect(await reads(browser, null, issueId)).toBe(true);
    expect(await journal.hasReadAccess({ id: owner, role: "member" }, null, issueId)).toBe(true);
    expect(await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, owner))).toHaveLength(0);
  });

  it("a buyer already on file can set a first password when they have no working link", async () => {
    const email = "first-purchase@example.org";
    const owner = await existing(email);
    const { sessionId } = await paidGuest(email);

    await openSuccessPage(sessionId);

    const links = await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, owner));
    expect(links.map((l) => l.purpose)).toEqual(["set-password"]);
    expect(sent.filter((m) => [m.to].flat().includes(email) && /\/reset-password\//.test(`${m.text ?? ""}${m.html ?? ""}`))).toHaveLength(1);
  });

  it("an archived buyer is sent no password link, and their browser still reads what they bought", async () => {
    const email = "filed-away@example.org";
    const owner = await existing(email);
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, owner));

    const { browser } = await buys(email);

    expect(accessEmails()).toHaveLength(0);
    expect(await linksOf(owner)).toHaveLength(0);
    expect(await reads(browser, articleId, issueId)).toBe(true);
  });

  const accessEmails = () => sent.filter((m) => /\/reset-password\//.test(`${m.text ?? ""}${m.html ?? ""}`));
  const linksOf = (memberId: string) => db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, memberId));
  const buys = async (email: string, what: "article" | "issue" = "article") => openSuccessPage((await paidGuest(email, what)).sessionId);

  it.each([
    ["fails", { ok: false, reason: "error", cause: "rejected" }],
    ["is withheld", { ok: true, id: "held", withheld: true }],
    ["is refused by the do-not-email list", { ok: false, reason: "error", cause: "rejected", detail: "on the do-not-email list" }],
  ] as const)("a purchase email that %s leaves no link behind, so the next purchase sends one", async (_how, answer) => {
    const owner = await existing("unlucky@example.org");
    refusal = answer;
    await buys("unlucky@example.org");
    expect(await linksOf(owner)).toHaveLength(0);

    refusal = null;
    await buys("unlucky@example.org", "issue");
    expect(accessEmails()).toHaveLength(1);
    expect(await linksOf(owner)).toHaveLength(1);
  });

  it("a second purchase sends no second link while the first is live, and does once it has expired", async () => {
    const owner = await existing("twice@example.org");
    await buys("twice@example.org");
    await buys("twice@example.org", "issue");
    expect(accessEmails()).toHaveLength(1);

    await db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.passwordResetTokens.memberId, owner));
    await db.delete(schema.contributions);
    await buys("twice@example.org");
    expect(accessEmails()).toHaveLength(2);
    expect(await linksOf(owner)).toHaveLength(1);
  });

  it("two purchases settling at once give one link and one email", async () => {
    const owner = await existing("both-at-once@example.org");
    const [a, b] = [await paidGuest("both-at-once@example.org"), await paidGuest("both-at-once@example.org", "issue")];
    await Promise.all([openSuccessPage(a.sessionId), openSuccessPage(b.sessionId)]);
    expect(accessEmails()).toHaveLength(1);
    expect(await linksOf(owner)).toHaveLength(1);
  });

  it.each(["verify", "reset"] as const)("a live %s link alone does not stop the purchase email, and keeps working", async (purpose) => {
    const owner = await existing("other-link@example.org");
    await db.insert(schema.passwordResetTokens).values({ id: "other-link", memberId: owner, purpose, expiresAt: new Date(Date.now() + 3_600_000) });
    await buys("other-link@example.org");
    expect(accessEmails()).toHaveLength(1);
    expect((await linksOf(owner)).map((l) => l.purpose).sort()).toEqual([purpose, "set-password"].sort());
  });

  it("a staff member's email: no session, whatever the role", async () => {
    await existing("chair@example.org", "superadmin");
    const { sessionId } = await paidGuest("chair@example.org");

    const { browser } = await openSuccessPage(sessionId);

    expect(browser.set).not.toContain("harbour_session");
    expect(await allSessions()).toHaveLength(0);
  });

  it("the webhook landing first changes nothing: still no session, still the grant", async () => {
    const { sessionId, contributionId } = await paidGuest("quick-webhook@example.org");
    await stripe.applySettlement({
      kind: "settle_contribution",
      contributionId,
      paymentIntentId: "pi_webhook",
      invoiceId: null,
      customerEmail: "quick-webhook@example.org",
      customerName: "Quick Webhook",
    });

    const { browser } = await openSuccessPage(sessionId);

    expect(browser.set).toEqual(["harbour_purchases"]);
    expect(await allSessions()).toHaveLength(0);
  });

  it("a replayed success URL grants nothing in another browser; a reload in the paying one still reads", async () => {
    const { sessionId } = await paidGuest("replayed@example.org");
    const { browser: payer } = await openSuccessPage(sessionId);

    const { res: elsewhere, browser: stranger } = await openSuccessPage(sessionId);
    expect(stranger.set).toEqual([]);
    expect(elsewhere.headers.get("location"), "the ordinary door").toBe(`/sign-in?next=${encodeURIComponent("/journal/bought?purchased=1")}`);
    expect(await reads(stranger, articleId, issueId)).toBe(false);

    const { res: reload } = await openSuccessPage(sessionId, payer);
    expect(reload.headers.get("location")).toBe("/journal/bought?purchased=1");
    expect(await allSessions()).toHaveLength(0);
  });

  it("any other guest payment through the claim route (a donation) signs nobody in and grants nothing", async () => {
    const { sessionId } = await paidGuest("donor@example.org", "donation");

    const { browser } = await openSuccessPage(sessionId);

    expect(browser.set).toEqual([]);
    expect(await allSessions()).toHaveLength(0);
  });

  it("🛑 the article grant reads that article and nothing else", async () => {
    const { sessionId } = await paidGuest("reader@example.org");
    const { browser } = await openSuccessPage(sessionId);

    expect(await reads(browser, articleId, issueId), "the article bought").toBe(true);
    expect(await reads(browser, sameIssueArticleId, issueId), "another article in its issue").toBe(false);
    expect(await reads(browser, otherArticleId, null), "an article in another issue").toBe(false);
    expect(await reads(browser, null, issueId), "the whole issue's PDF").toBe(false);
    expect(await reads(browser, null, null), "the paywalled search snippets").toBe(false);
  });

  it("an issue grant reads that issue's articles and PDF, and no other issue", async () => {
    const { sessionId } = await paidGuest("issue-reader@example.org", "issue");
    const { browser } = await openSuccessPage(sessionId);

    expect(await reads(browser, articleId, issueId)).toBe(true);
    expect(await reads(browser, sameIssueArticleId, issueId)).toBe(true);
    expect(await reads(browser, null, issueId)).toBe(true);
    expect(await reads(browser, otherArticleId, null)).toBe(false);
  });

  it("a forged or altered grant reads nothing, and a refund ends a real one", async () => {
    const { sessionId, contributionId } = await paidGuest("refunded@example.org");
    const { browser } = await openSuccessPage(sessionId);
    const real = browser.values.get("harbour_purchases")!;

    const [expires, , sig] = real.split(".");
    const forged = jar({ harbour_purchases: `${expires}.${contributionId}_00000000-0000-4000-8000-000000000000.${sig}` });
    expect(grant.purchaseGrantsFrom(forged.cookies)).toEqual([]);
    expect(grant.purchaseGrantsFrom(jar({ harbour_purchases: `${expires}.${contributionId}.not-the-signature` }).cookies)).toEqual([]);

    await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, contributionId));
    expect(await reads(browser, articleId, issueId)).toBe(false);
  });

  it("🛑 the purchase email's link sets the password, and only then does the account sign in", async () => {
    const { sessionId } = await paidGuest("receipt@example.org");
    await openSuccessPage(sessionId);
    expect(await allSessions(), "paying opened no way into the account").toHaveLength(0);
    const PASSWORD = "a long enough passphrase 7";

    const signIn = async () => {
      const browser = jar();
      const res = await loginRoute.POST({
        request: new Request("http://localhost/api/auth/login", {
          method: "POST",
          body: new URLSearchParams({ email: "receipt@example.org", password: PASSWORD }),
          headers: { "content-type": "application/x-www-form-urlencoded" },
        }),
        url: new URL("http://localhost/api/auth/login"),
        clientAddress: "192.0.2.10",
        cookies: browser.cookies,
        redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      } as never);
      return { location: res.headers.get("location"), session: browser.set.includes("harbour_session") };
    };
    expect((await signIn()).session, "no password exists until the link is used").toBe(false);

    const email = sent.find((m) => [m.to].flat().includes("receipt@example.org"));
    expect(email, "the purchase email went to the address paid with").toBeTruthy();
    const token = `${email!.text ?? ""}${email!.html ?? ""}`.match(/\/reset-password\/([A-Za-z0-9_-]+)/)![1]!;
    const body = new FormData();
    body.set("token", token);
    body.set("next", PASSWORD);
    body.set("confirm", PASSWORD);
    const set = await resetRoute.POST({
      request: new Request("http://localhost/api/auth/reset-password", { method: "POST", body }),
      url: new URL("http://localhost/api/auth/reset-password"),
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      cookies: jar().cookies,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    expect(set.headers.get("location")).toMatch(/^\/sign-in\?reset=/);

    expect((await signIn()).session, "the password set from the link signs in").toBe(true);
  });

  it("🛑 two claims of one success URL at once: exactly one browser gets the grant", async () => {
    const { sessionId } = await paidGuest("double@example.org");

    const [a, b] = await Promise.all([openSuccessPage(sessionId), openSuccessPage(sessionId)]);

    const granted = [a, b].filter((r) => r.browser.set.includes("harbour_purchases"));
    expect(granted).toHaveLength(1);
    expect(await allSessions()).toHaveLength(0);
  });

  it("signed in to a different account than the address paid with: the browser gets the grant, and no session", async () => {
    const other = await existing("someone-else@example.org");
    const { sessionId } = await paidGuest("paid-with@example.org");

    const { res, browser } = await openSuccessPage(sessionId, jar(), "/journal/bought", { id: other });

    expect(res.headers.get("location")).toBe("/journal/bought?purchased=1");
    expect(browser.set).toEqual(["harbour_purchases"]);
    expect(await reads(browser, articleId, issueId)).toBe(true);
    expect(await allSessions()).toHaveLength(0);
  });

  it("signed in to the account the purchase is on: no cookie, the account reads it", async () => {
    const owner = await existing("owner@example.org");
    const { sessionId } = await paidGuest("owner@example.org");

    const { res, browser } = await openSuccessPage(sessionId, jar(), "/journal/bought", { id: owner });

    expect(res.headers.get("location")).toBe("/journal/bought?purchased=1");
    expect(browser.set).toEqual([]);
    expect(await journal.hasReadAccess({ id: owner, role: "member" }, articleId, issueId)).toBe(true);
  });

  it("a second purchase in the same browser keeps the first", async () => {
    const first = await paidGuest("two-buys@example.org");
    const { browser } = await openSuccessPage(first.sessionId);
    const second = await paidGuest("two-buys@example.org", "issue");
    await openSuccessPage(second.sessionId, browser);

    expect(grant.purchaseGrantsFrom(browser.cookies).sort()).toEqual([first.contributionId, second.contributionId].sort());
    expect(await reads(browser, otherArticleId, null)).toBe(false);
    expect(await reads(browser, sameIssueArticleId, issueId), "the issue bought second").toBe(true);
  });

  it("an expired grant reads nothing, and one browser holds at most the 20 latest purchases", async () => {
    const { contributionId } = await paidGuest("expired@example.org");
    const old = grant.purchaseGrantValue([contributionId], Date.now() - 31 * 86_400_000)!;
    expect(grant.readPurchaseGrant(old)).toEqual([]);

    const ids = Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(grant.readPurchaseGrant(grant.purchaseGrantValue(ids))).toEqual(ids.slice(1));
  });

  it("a box that sends email with no secret to sign with sets no grant, and sends the buyer to sign in", async () => {
    vi.stubEnv("EMAIL_SENDING_ENABLED", "true");
    vi.stubEnv("UNSUBSCRIBE_SECRET", "");
    vi.stubEnv("TWO_FACTOR_KEY", "");
    try {
      const { sessionId } = await paidGuest("no-secret@example.org");
      const { res, browser } = await openSuccessPage(sessionId);
      expect(browser.set).toEqual([]);
      expect(res.headers.get("location")).toBe(`/sign-in?next=${encodeURIComponent("/journal/bought?purchased=1")}`);
      expect(await allSessions()).toHaveLength(0);
    } finally {
      vi.stubEnv("EMAIL_SENDING_ENABLED", "");
      vi.stubEnv("UNSUBSCRIBE_SECRET", "");
      vi.stubEnv("TWO_FACTOR_KEY", "");
    }
  });

  it("the galley and issue PDF downloads honour the grant for what was bought, and nothing else", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    const galleyFor = async (art: string) => {
      const key = `journal/${art}/pdf.pdf`;
      await storage.putObject(key, pdf, "application/pdf");
      const [g] = await db.insert(schema.articleGalleys).values({ articleId: art, format: "pdf", fileKey: key, mime: "application/pdf", sizeBytes: pdf.length }).returning();
      return g!.id;
    };
    const issueKey = `journal/issues/${issueId}/issue.pdf`;
    await storage.putObject(issueKey, pdf, "application/pdf");
    await db.update(schema.journalIssues).set({ pdfFileKey: issueKey }).where(eq(schema.journalIssues.id, issueId));
    const bought = await galleyFor(articleId);
    const beside = await galleyFor(sameIssueArticleId);

    const get = (route: typeof galleyRoute | typeof pdfRoute, id: string, browser: ReturnType<typeof jar>) =>
      route.GET({
        params: { id },
        request: new Request(`http://localhost/x/${id}`),
        locals: { actor: null },
        cookies: browser.cookies,
        redirect: (to: string, status: number) => new Response(null, { status, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any) as Promise<Response>;

    const article = await paidGuest("galley@example.org");
    const { browser: articleBuyer } = await openSuccessPage(article.sessionId);
    expect((await get(galleyRoute, bought, articleBuyer)).status, "the bought article's galley").toBe(200);
    expect((await get(galleyRoute, beside, articleBuyer)).status, "its neighbour's galley").toBe(303);
    expect((await get(pdfRoute, issueId, articleBuyer)).status, "the issue PDF").toBe(303);
    expect((await get(galleyRoute, bought, jar())).status, "no grant").toBe(303);

    const issue = await paidGuest("issue-pdf@example.org", "issue");
    const { browser: issueBuyer } = await openSuccessPage(issue.sessionId);
    expect((await get(pdfRoute, issueId, issueBuyer)).status, "the bought issue's PDF").toBe(200);
    expect((await get(galleyRoute, beside, issueBuyer)).status, "an article in it").toBe(200);
  });

  it("never redirects off the site, whatever `back` says", async () => {
    // `/\evil.example` passed the old "starts with / but not //" test, and every
    // browser reads it as https://evil.example/.
    for (const back of ["/\\evil.example", "//evil.example", "https://evil.example", "/%5Cevil.example"]) {
      const { res } = await openSuccessPage("not-a-session", jar(), back);
      expect(res.headers.get("location"), back).toBe("/journal");
    }
  });

  describe("a buyer whose record the monthly job archived", () => {
    const EMAIL = "long-lapsed@example.org";
    const PASSWORD = "a long enough passphrase 7";
    const body = (m: { text?: string; html?: string }) => `${m.text ?? ""}${m.html ?? ""}`;
    const to = (address: string) => sent.filter((m) => [m.to].flat().includes(address));
    const tokenIn = (m: { text?: string; html?: string }) => body(m).match(/\/reset-password\/([A-Za-z0-9_-]+)/)![1]!;
    const record = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!;
    const notices = () => to("chair@example.org").filter((m) => /archived/.test(body(m)));

    async function archived(over: Partial<typeof import("../../src/db/schema/index.js").members.$inferInsert> = {}) {
      const id = await existing(EMAIL);
      await db
        .update(schema.members)
        .set({ filingState: "archived", archivedAt: new Date(), archivedReason: "Lapsed more than 24 months", marketingOptIn: false, directoryOptIn: false, ...over })
        .where(eq(schema.members.id, id));
      return id;
    }

    /** The webhook alone: the buyer's success page never loads. */
    async function settle(paid: { contributionId: string }, email = EMAIL) {
      await stripe.applySettlement({ kind: "settle_contribution", contributionId: paid.contributionId, paymentIntentId: `pi_${paid.contributionId}`, invoiceId: null, customerEmail: email, customerName: "Typed On Stripe" });
    }

    async function submit(token: string) {
      const form = new FormData();
      form.set("token", token);
      form.set("next", PASSWORD);
      form.set("confirm", PASSWORD);
      const res = await resetRoute.POST({
        request: new Request("http://localhost/api/auth/reset-password", { method: "POST", body: form }),
        url: new URL("http://localhost/api/auth/reset-password"),
        redirect: (dest: string, status = 302) => new Response(null, { status, headers: { location: dest } }),
        cookies: jar().cookies,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);
      return res.headers.get("location")!;
    }

    it("emails a link to the record's address, once, and restores nothing until it is used", async () => {
      const owner = await archived();
      const paid = await paidGuest(EMAIL);
      await settle(paid);
      await settle(paid);

      const linkMails = accessEmails();
      expect(linkMails).toHaveLength(1);
      expect([linkMails[0]!.to].flat()).toEqual([EMAIL]);
      expect(body(linkMails[0]!), "the buyer is not told how their record is filed").not.toMatch(/archiv/i);
      expect(to(EMAIL).some((m) => body(m).includes("Set a password with the link we emailed you")), "the receipt points at it").toBe(true);
      const kept = await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, owner));
      expect(kept.map((k) => k.body).join(), "the copy on the record holds no link").not.toMatch(/reset-password\/./);

      const pwd = await import("../../src/services/password-reset.js");
      expect((await pwd.lookupResetToken(tokenIn(linkMails[0]!), pwd.PASSWORD_PURPOSES)).state, "opening the page").toBe("live");
      expect((await record(owner)).filingState).toBe("archived");
    });

    it("using the link restores the record, sets the password and nothing else, once", async () => {
      const owner = await archived();
      const [tier] = await db.insert(schema.membershipTiers).values({ name: "UK member", slug: "uk", pricePennies: 5000, billingInterval: "year" }).returning();
      await db.insert(schema.memberships).values({ memberId: owner, tierId: tier!.id, status: "lapsed" });
      await settle(await paidGuest(EMAIL));
      const token = tokenIn(accessEmails()[0]!);

      expect(await submit(token)).toBe("/sign-in?reset=set");

      const after = await record(owner);
      expect(after).toMatchObject({ filingState: "member", archivedAt: null, archivedReason: null, marketingOptIn: false, directoryOptIn: false });
      const memberships = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, owner));
      expect(memberships.map((m) => m.status)).toEqual(["lapsed"]);
      const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, owner));
      expect(audit.find((a) => a.action === "member.reinstated")?.detail).toEqual({ via: "purchase-link" });
      expect(await journal.hasReadAccess({ id: owner, role: "member" }, articleId, issueId)).toBe(true);

      await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, owner));
      expect(await submit(token), "single use").toContain("error=invalid");
      expect((await record(owner)).filingState).toBe("archived");
    });

    it("a send that did not leave is retried, and only one email results", async () => {
      await archived();
      const paid = await paidGuest(EMAIL);
      refusal = { ok: false, reason: "error", cause: "rejected" };
      await settle(paid);
      expect(accessEmails()).toHaveLength(0);

      refusal = null;
      const emails = await import("../../src/services/payment-emails.js");
      const retry = { fn: "restore-link" as const, contributionId: paid.contributionId };
      await emails.runPaymentEmailRetry(retry);
      await emails.runPaymentEmailRetry(retry);
      expect(accessEmails()).toHaveLength(1);
      expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
    });

    it.each(["by hand", "with an erasure request open", "holding a staff role"] as const)("filed %s: no link, and the office is told once", async (how) => {
      const chair = await existing("chair@example.org", "superadmin");
      const owner = await archived(how === "by hand" ? { archivedBy: chair, archivedReason: "Asked to leave" } : {});
      if (how === "with an erasure request open") await openRequest(owner);
      if (how === "holding a staff role") await grantRoles(owner, ["superadmin"]);
      const paid = await paidGuest(EMAIL);

      await settle(paid);
      await settle(paid);

      expect(accessEmails()).toHaveLength(0);
      expect((await record(owner)).filingState).toBe("archived");
      expect(notices().filter((m) => /journal/.test(body(m)))).toHaveLength(1);
    });

    it("an erased or merged record, or an unpaid purchase, gets nothing", async () => {
      const owner = await archived({ deletedAt: new Date() });
      const paid = await paidGuest(EMAIL);
      await db.update(schema.contributions).set({ status: "succeeded", memberId: owner }).where(eq(schema.contributions.id, paid.contributionId));
      const emails = await import("../../src/services/payment-emails.js");
      expect(await emails.sendRestoreLink(paid.contributionId)).toBe("not_sent");

      await db.update(schema.members).set({ deletedAt: null }).where(eq(schema.members.id, owner));
      await db.update(schema.contributions).set({ status: "pending" }).where(eq(schema.contributions.id, paid.contributionId));
      expect(await emails.sendRestoreLink(paid.contributionId)).toBe("not_sent");
      expect(sent).toHaveLength(0);
    });

    it.each(["archived again by hand", "asked to be erased", "merged away", "given another address", "expired", "refunded"] as const)("a link %s since it was sent restores nothing", async (what) => {
      const owner = await archived();
      const paid = await paidGuest(EMAIL);
      await settle(paid);
      const token = tokenIn(accessEmails()[0]!);
      const set = (values: Record<string, unknown>) => db.update(schema.members).set(values).where(eq(schema.members.id, owner));
      if (what === "archived again by hand") await set({ archivedBy: await existing("office@example.org", "superadmin") });
      if (what === "asked to be erased") await openRequest(owner);
      if (what === "merged away") await set({ deletedAt: new Date() });
      if (what === "given another address") await set({ email: "moved@example.org" });
      if (what === "expired") await db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) });
      if (what === "refunded") await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, paid.contributionId));

      const where = await submit(token);

      expect((await record(owner)).filingState).toBe("archived");
      expect(where).toContain("error=invalid");
    });

    it("a welcome resend is sent nothing", async () => {
      const owner = await archived();
      await settle(await paidGuest(EMAIL));
      const before = sent.length;
      const pwd = await import("../../src/services/password-reset.js");
      expect(await pwd.resendWelcome(owner, { baseUrl: "http://localhost" })).toBe(false);
      expect(sent).toHaveLength(before);
    });

    const forgot = async () => {
      sent.length = 0;
      const pwd = await import("../../src/services/password-reset.js");
      await pwd.requestPasswordReset(EMAIL, { baseUrl: "http://localhost" });
    };
    const expire = () => db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) });

    it("a forgotten-password request after the link expired sends a fresh one, which restores", async () => {
      const owner = await archived();
      await settle(await paidGuest(EMAIL));
      await expire();
      await forgot();
      expect(accessEmails()).toHaveLength(1);
      expect([accessEmails()[0]!.to].flat()).toEqual([EMAIL]);
      expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
      expect((await record(owner)).filingState).not.toBe("archived");
    });

    it("the fresh link is for the newest paid purchase, and an earlier live link stays", async () => {
      await archived();
      const first = await paidGuest(EMAIL);
      await settle(first);
      const earlier = tokenIn(accessEmails()[0]!);
      const second = await paidGuest(EMAIL, "issue");
      await settle(second);
      await forgot();
      expect(tokenIn(accessEmails()[0]!).startsWith(second.contributionId.replaceAll("-", ""))).toBe(true);
      expect(await submit(earlier)).toBe("/sign-in?reset=set");
    });

    it.each(["refunded", "asked to be erased", "archived by hand", "never bought"] as const)("a forgotten-password request is sent nothing when %s", async (how) => {
      const chair = await existing("chair@example.org", "superadmin");
      const owner = await archived(how === "archived by hand" ? { archivedBy: chair, archivedReason: "Asked to leave" } : {});
      if (how !== "never bought") {
        const paid = await paidGuest(EMAIL);
        await settle(paid);
        if (how === "refunded") await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, paid.contributionId));
      }
      if (how === "asked to be erased") await openRequest(owner);
      await expire();
      await forgot();
      expect(sent).toHaveLength(0);
    });

    it("the fresh link passes over a repeat purchase the office is to refund", async () => {
      await archived();
      const first = await paidGuest(EMAIL);
      await settle(first);
      await expire();
      const repeat = await paidGuest(EMAIL);
      await settle(repeat);
      await forgot();
      expect(tokenIn(accessEmails()[0]!).startsWith(first.contributionId.replaceAll("-", ""))).toBe(true);
    });

    it("a fresh link is logged on the member's record, without the link", async () => {
      const owner = await archived();
      await settle(await paidGuest(EMAIL));
      await expire();
      const logged = async () => (await db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, owner))).filter((c) => c.kind?.startsWith("restore-link:"));
      expect(await logged()).toHaveLength(1);
      await forgot();
      await forgot();
      const rows = await logged();
      expect(rows).toHaveLength(3);
      expect(rows.map((r) => r.subject)).toEqual([rows[0]!.subject, rows[0]!.subject, rows[0]!.subject]);
      expect(rows.map((r) => r.body).join()).not.toMatch(/reset-password\/./);
      expect(rows.map((r) => r.body)).not.toContain("Not confirmed as sent.");
    });

    it("forgotten-password requests are limited to three links a day", async () => {
      await archived();
      await settle(await paidGuest(EMAIL));
      sent.length = 0;
      const pwd = await import("../../src/services/password-reset.js");
      for (let i = 0; i < 5; i++) await pwd.requestPasswordReset(EMAIL, { baseUrl: "http://localhost" });
      expect(accessEmails()).toHaveLength(3);
    });

    it("a fresh link whose email did not leave is not left live", async () => {
      await archived();
      await settle(await paidGuest(EMAIL));
      await db.delete(schema.passwordResetTokens);
      refusal = { ok: false, reason: "error", cause: "rejected" };
      await forgot();
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });

    it("buying again after the link expired sends another", async () => {
      await archived();
      await settle(await paidGuest(EMAIL));
      await expire();
      sent.length = 0;

      await settle(await paidGuest(EMAIL));

      expect(accessEmails()).toHaveLength(1);
      expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
    });

    it.each(["send", "copy"] as const)("a staff link (%s), used or not, leaves the link alone", async (route) => {
      const chair = await existing("chair@example.org", "superadmin");
      const owner = await archived();
      await settle(await paidGuest(EMAIL));
      const restore = tokenIn(accessEmails()[0]!);
      const pwd = await import("../../src/services/password-reset.js");
      const issued = await pwd.issueAdminResetLink({ id: chair, role: "superadmin" }, owner, { baseUrl: "http://localhost", route });
      const staffToken = route === "copy" ? issued.link!.split("/").pop()! : tokenIn(to(EMAIL).at(-1)!);
      expect((await pwd.resetPassword(staffToken, PASSWORD)).result).toBe("ok");
      expect((await record(owner)).filingState).toBe("archived");

      expect(await submit(restore)).toBe("/sign-in?reset=set");
      expect((await record(owner)).filingState).not.toBe("archived");
    });

    it("a link is for its own purchase: another paid one does not stand in for a refunded one", async () => {
      const owner = await archived();
      const paid = await paidGuest(EMAIL);
      await settle(paid);
      const token = tokenIn(accessEmails()[0]!);
      await settle(await paidGuest(EMAIL, "issue"));
      await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, paid.contributionId));
      expect(await submit(token)).toContain("error=invalid");
      expect((await record(owner)).filingState).toBe("archived");
    });

    it("a link used after the record came back another way sets nothing", async () => {
      const owner = await archived();
      await settle(await paidGuest(EMAIL));
      await db.update(schema.members).set({ filingState: "member", archivedAt: null, archivedReason: null }).where(eq(schema.members.id, owner));
      expect(await submit(tokenIn(accessEmails()[0]!))).toContain("error=invalid");
    });

    it("the wording backfilled at migration is a lapse too", async () => {
      await archived({ archivedReason: "Lapsed 24 months (backfilled at migration)" });
      await settle(await paidGuest(EMAIL));
      expect(accessEmails()).toHaveLength(1);
    });

    it("a link whose email did not leave is not left live", async () => {
      await archived();
      refusal = { ok: false, reason: "error", cause: "rejected" };
      await settle(await paidGuest(EMAIL));
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });

    it("the office's notice that did not leave is retried, and arrives once", async () => {
      const chair = await existing("chair@example.org", "superadmin");
      await archived({ archivedBy: chair, archivedReason: "Asked to leave" });
      const paid = await paidGuest(EMAIL);
      refusal = { ok: false, reason: "error", cause: "rejected" };
      await settle(paid);
      expect(notices()).toHaveLength(0);
      const retry = { fn: "restore-link" as const, contributionId: paid.contributionId };
      expect(queued).toContainEqual(retry);

      refusal = null;
      const emails = await import("../../src/services/payment-emails.js");
      await emails.runPaymentEmailRetry(retry);
      await emails.runPaymentEmailRetry(retry);
      expect(notices().filter((m) => /journal/.test(body(m)))).toHaveLength(1);
    });

    it("buying again what they already hold still sends the link, for the purchase they hold", async () => {
      const owner = await archived();
      const first = await paidGuest(EMAIL);
      await db.update(schema.contributions).set({ status: "succeeded", memberId: owner, stripePaymentIntentId: "pi_first" }).where(eq(schema.contributions.id, first.contributionId));

      await settle(await paidGuest(EMAIL));

      expect(accessEmails()).toHaveLength(1);
      expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
    });

    describe("and who bought an event's recording", () => {
      let eventId: string;

      beforeEach(async () => {
        const ended = new Date(Date.now() - 86_400_000);
        const [ev] = await db.insert(schema.events).values({ slug: "anxiety", title: "Anxiety", startsAt: ended, endsAt: ended, published: true }).returning({ id: schema.events.id });
        eventId = ev!.id;
        await db.insert(schema.eventRecordings).values({ eventId, label: "Keynote", url: "https://vimeo.com/keynote", visibility: "booked" });
      });

      /** The checkout `bookRecording` leaves waiting for Stripe. */
      async function recording(memberId: string, over: Partial<typeof import("../../src/db/schema/index.js").contributions.$inferInsert> = {}) {
        const [c] = await db
          .insert(schema.contributions)
          .values({ memberId, type: "event_ticket", amountPennies: 1000, status: "pending", metadata: { eventId, ticket: "Recording", recording: true }, ...over })
          .returning({ id: schema.contributions.id });
        await db.insert(schema.eventRecordingTickets).values({ eventId, memberId, contributionId: c!.id, pricePennies: 1000 });
        return { contributionId: c!.id };
      }
      const watches = async (id: string) => (await (await import("../../src/services/event-recordings.js")).listRecordingsForViewer({ id, role: "member" }, eventId)).some((r) => !r.locked);

      it("is emailed a link about the recording, and using it restores the record and opens it", async () => {
        const owner = await archived();
        const paid = await recording(owner);
        await settle(paid);
        await settle(paid);

        expect(accessEmails()).toHaveLength(1);
        expect([accessEmails()[0]!.to].flat()).toEqual([EMAIL]);
        expect(body(accessEmails()[0]!)).toContain("Anxiety");
        expect(body(accessEmails()[0]!), "not the journal's email").not.toMatch(/keep reading/i);
        expect((await record(owner)).filingState).toBe("archived");

        expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
        expect(await record(owner)).toMatchObject({ filingState: "contact", marketingOptIn: false, directoryOptIn: false });
        expect(await watches(owner)).toBe(true);
      });

      it("is sent no link while the record is not archived", async () => {
        const owner = await existing(EMAIL);
        await settle(await recording(owner));
        expect(accessEmails()).toHaveLength(0);
      });

      it.each(["by hand", "with an erasure request open", "holding a staff role"] as const)("filed %s: no link, and the office is told once", async (how) => {
        const chair = await existing("chair@example.org", "superadmin");
        const owner = await archived(how === "by hand" ? { archivedBy: chair, archivedReason: "Asked to leave" } : {});
        if (how === "with an erasure request open") await openRequest(owner);
        if (how === "holding a staff role") await grantRoles(owner, ["superadmin"]);
        const paid = await recording(owner);

        await settle(paid);
        await settle(paid);

        expect(accessEmails()).toHaveLength(0);
        expect(notices()).toHaveLength(1);
        expect(body(notices()[0]!)).toMatch(/recording/i);
        expect(body(notices()[0]!)).not.toMatch(/journal/i);
      });

      it("a forgotten-password request sends a fresh link for it, and none once refunded", async () => {
        const owner = await archived();
        const paid = await recording(owner, { status: "succeeded" });
        await forgot();
        expect(accessEmails()).toHaveLength(1);
        const token = tokenIn(accessEmails()[0]!);

        await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, paid.contributionId));
        expect(await submit(token)).toContain("error=invalid");
        await forgot();
        expect(sent).toHaveLength(0);
      });

      const gone = {
        "the event is unpublished": () => db.update(schema.events).set({ published: false }).where(eq(schema.events.id, eventId)),
        "the recording is removed": () => db.delete(schema.eventRecordings).where(eq(schema.eventRecordings.eventId, eventId)),
        "the recording is now members only": () => db.update(schema.eventRecordings).set({ visibility: "members" }).where(eq(schema.eventRecordings.eventId, eventId)),
      };
      const cases = Object.keys(gone) as (keyof typeof gone)[];

      it.each(cases)("sends no link when %s", async (how) => {
        const owner = await archived();
        await gone[how]();
        await settle(await recording(owner));
        await forgot();
        expect(sent).toHaveLength(0);
      });

      it.each(cases)("a link restores nothing once %s", async (how) => {
        const owner = await archived();
        await settle(await recording(owner));
        const token = tokenIn(accessEmails()[0]!);
        await gone[how]();
        expect(await submit(token)).toContain("error=invalid");
        expect((await record(owner)).filingState).toBe("archived");
      });

      it("the fresh link falls back to an older purchase that can still be watched", async () => {
        const owner = await archived();
        const older = await recording(owner, { status: "succeeded" });
        const kept = eventId;
        const [ev] = await db.insert(schema.events).values({ slug: "dread", title: "Dread", startsAt: new Date(Date.now() - 86_400_000), published: true }).returning({ id: schema.events.id });
        eventId = ev!.id;
        await recording(owner, { status: "succeeded" });
        eventId = kept;
        await forgot();
        expect(accessEmails()).toHaveLength(1);
        expect(tokenIn(accessEmails()[0]!).startsWith(older.contributionId.replaceAll("-", ""))).toBe(true);
        expect(await submit(tokenIn(accessEmails()[0]!))).toBe("/sign-in?reset=set");
        expect(await watches(owner)).toBe(true);
      });

      it("buying it again still sends the link, for the purchase they hold", async () => {
        const owner = await archived();
        const first = await recording(owner, { status: "succeeded", stripePaymentIntentId: "pi_first" });
        await settle(await recording(owner));
        expect(accessEmails()).toHaveLength(1);
        expect(tokenIn(accessEmails()[0]!).startsWith(first.contributionId.replaceAll("-", ""))).toBe(true);
      });

      it("a booked place is not a purchase to restore by", async () => {
        const owner = await archived();
        const [c] = await db
          .insert(schema.contributions)
          .values({ memberId: owner, type: "event_ticket", amountPennies: 4500, status: "succeeded", metadata: { eventId, ticket: "Standard" } })
          .returning({ id: schema.contributions.id });
        const emails = await import("../../src/services/payment-emails.js");
        expect(await emails.sendRestoreLink(c!.id)).toBe("not_sent");
        await forgot();
        expect(sent).toHaveLength(0);
      });
    });

    it("the success page says the same for an archived address as for one nobody holds", async () => {
      await archived();
      const known = await buys(EMAIL);
      const unknown = await buys("nobody-yet@example.org");
      for (const r of [known, unknown]) {
        expect(r.res.status).toBe(303);
        expect(r.res.headers.get("location")).toBe("/journal/bought?purchased=1");
        expect(r.browser.set).toEqual(["harbour_purchases"]);
      }
    });

    const openRequest = (memberId: string) =>
      db.insert(schema.erasureRequests).values({ memberId, personLabel: "Already Here", receivedAt: new Date(), dueAt: new Date(), arrivedVia: "email", loggedByLabel: "Office" });
  });
});

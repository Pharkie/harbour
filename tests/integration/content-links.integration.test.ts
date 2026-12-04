import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The broken-link report end to end (docs/reports.md, "Broken links").
//
// 🛑 NOTHING HERE TOUCHES THE REAL INTERNET. Every fetch goes through a stub
// handed in as `fetchImpl`, which is why that parameter exists on every entry
// point: one flaky third-party host would otherwise make this suite depend on
// the weather, and a link checker's test suite hammering real sites is the
// behaviour the politeness rules exist to prevent.
//
// The cases a code read would get wrong: an internal marker pointing at an
// UNPUBLISHED page (broken, and silently so on the live site), a moved path
// (redirected), and a member website (read across, never re-fetched).

const UNPUBLISHED_BODY = "<p>Draft words</p>";

describe.skipIf(!hasDb)("content link scan (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/content-links.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  let staff: { id: string };
  let livePageId: string;
  let hiddenPageId: string;

  /** A stub that answers by URL, and records what it was asked. Anything not in
   *  the map is a hard failure: a scan reaching an address this test did not
   *  arrange for is the bug, not an inconvenience. */
  const stubFetch = (answers: Record<string, { status: number; headers?: Record<string, string>; url?: string; body?: string }>) => {
    const asked: string[] = [];
    const impl = (url: string, init: RequestInit) => {
      asked.push(`${String(init.method)} ${url}`);
      const a = answers[url];
      if (!a) return Promise.reject(new TypeError(`fetch failed (no stub for ${url})`));
      return Promise.resolve({
        status: a.status,
        url: a.url ?? url,
        headers: { get: (n: string) => a.headers?.[n.toLowerCase()] ?? null },
        text: () => Promise.resolve(a.body ?? ""),
      } as unknown as Response);
    };
    return { impl, asked };
  };

  /** No waiting: the per-host gap is a second in production and would make this
   *  suite take minutes. The PACING is asserted separately, by counting calls. */
  const noSleep = () => Promise.resolve();

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/content-links.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    const [s] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "Office", lastName: "Staff" })
      .returning({ id: schema.members.id });
    staff = s!;

    // A PUBLISHED page and an UNPUBLISHED one, so an internal marker can point
    // at each and the two answers can be told apart.
    const [live] = await db
      .insert(schema.sitePages)
      .values({
        slug: "about",
        draft: { title: "About", heading: "About", description: "", body: "<p>About us</p>" },
        published: { title: "About", heading: "About", description: "", body: "<p>About us</p>" },
        publishedAt: new Date(),
      })
      .returning({ id: schema.sitePages.id });
    livePageId = live!.id;

    const [hidden] = await db
      .insert(schema.sitePages)
      .values({
        slug: "history",
        draft: { title: "History", heading: "History", description: "", body: UNPUBLISHED_BODY },
        published: null,
      })
      .returning({ id: schema.sitePages.id });
    hiddenPageId = hidden!.id;
  });

  const setPageBody = async (id: string, body: string) => {
    const content = { title: "About", heading: "About", description: "", body };
    await db.update(schema.sitePages).set({ draft: content, published: content }).where(eq(schema.sitePages.id, id));
  };

  const linkRow = async (url: string) => (await db.select().from(schema.contentLinks).where(eq(schema.contentLinks.url, url)))[0];

  // ── Extraction ─────────────────────────────────────────────────────────────

  it("finds a page's external link and records where it appears, with a way back to the editor", async () => {
    await setPageBody(livePageId, '<p>See the <a href="https://ukcp.org.uk/register">register</a>.</p>');

    await svc.persistScan(await svc.collectLinks(), new Date());

    const link = await linkRow("https://ukcp.org.uk/register");
    expect(link).toBeTruthy();
    expect(link!.kind).toBe("external");
    // Never fetched yet — the scan and the check are two passes on purpose.
    expect(link!.outcome).toBe("unchecked");

    const [place] = await db.select().from(schema.contentLinkOccurrences).where(eq(schema.contentLinkOccurrences.linkId, link!.id));
    expect(place!.source).toBe("page");
    expect(place!.sourceLabel).toBe("About");
    expect(place!.sourcePath).toBe(`/website/pages/${livePageId}`);
    expect(place!.excerpt).toBe("register");
  });

  it("🛑 an internal link to an UNPUBLISHED page is broken; one to a live page is not", async () => {
    await setPageBody(
      livePageId,
      `<p><a href="#" data-page-id="${livePageId}">Alive</a> and <a href="#" data-page-id="${hiddenPageId}">Hidden</a></p>`,
    );

    await svc.persistScan(await svc.collectLinks(), new Date());
    await svc.resolveInternal(new Date());

    expect((await linkRow(`page:${livePageId}`))!.outcome).toBe("ok");
    // On the live site this one is silently UNLINKED — the sentence keeps its
    // words and the reader never learns there was meant to be a link. Nothing
    // else in Harbour can find it.
    expect((await linkRow(`page:${hiddenPageId}`))!.outcome).toBe("not_found");
  });

  it("🛑 a path a page moved away from is Redirected, with where it goes; an article's address is fine", async () => {
    // Move to… moves a page's address, and a body that still links by the old
    // path reaches the page through its redirect, so it is not Not found.
    await db.update(schema.sitePages).set({ slug: "journal/about" }).where(eq(schema.sitePages.id, livePageId));
    await db.insert(schema.sitePageRedirects).values({ fromSlug: "about", pageId: livePageId });
    await db.insert(schema.journalArticles).values({ title: "Editorial", slug: "editorial" });
    await setPageBody(livePageId, '<p><a href="/about">Old</a> <a href="/journal/editorial">An article</a> <a href="/journal/nobody">Nothing</a></p>');

    await svc.persistScan(await svc.collectLinks(), new Date());
    await svc.resolveInternal(new Date());

    const moved = await linkRow("/about");
    expect(moved!.outcome).toBe("redirected");
    expect(moved!.redirectTarget).toBe("/journal/about");
    expect((await linkRow("/journal/editorial"))!.outcome).toBe("ok");
    expect((await linkRow("/journal/nobody"))!.outcome).toBe("not_found");
  });

  it("forgets a link once it is edited off the page, but never forgets a marked one", async () => {
    await setPageBody(livePageId, '<p><a href="https://gone.example.org/a">Gone</a> <a href="https://kept.example.org/b">Kept</a></p>');
    await svc.persistScan(await svc.collectLinks(), new Date());
    const marked = await linkRow("https://gone.example.org/a");
    await svc.markLink({ id: staff.id, role: "superadmin" }, marked!.id, "ignore");

    // Both links come off the page.
    await setPageBody(livePageId, "<p>No links at all</p>");
    await svc.persistScan(await svc.collectLinks(), new Date(Date.now() + 1000));

    // The unmarked one is gone; the marked one survives, so an address the
    // office has already ruled on comes back already answered.
    expect(await linkRow("https://kept.example.org/b")).toBeUndefined();
    expect(await linkRow("https://gone.example.org/a")).toBeTruthy();
    expect((await db.select().from(schema.contentLinkOccurrences)).length).toBe(0);
  });

  // ── Fetching ───────────────────────────────────────────────────────────────

  it("records each outcome from a stubbed response, and tries GET only when HEAD is not a success", async () => {
    await setPageBody(
      livePageId,
      [
        '<p><a href="https://ok.example.org/">Fine</a>',
        '<a href="https://gone.example.org/">Gone</a>',
        '<a href="https://guarded.example.org/">Guarded</a>',
        '<a href="https://broken.example.org/">Broken</a></p>',
      ].join(" "),
    );
    await svc.persistScan(await svc.collectLinks(), new Date());

    const { impl, asked } = stubFetch({
      "https://ok.example.org/": { status: 200 },
      "https://gone.example.org/": { status: 404 },
      "https://guarded.example.org/": { status: 503, headers: { server: "cloudflare" } },
      "https://broken.example.org/": { status: 500 },
    });
    await svc.checkOutstanding({ fetchImpl: impl, sleep: noSleep });

    expect((await linkRow("https://ok.example.org/"))!.outcome).toBe("ok");
    expect((await linkRow("https://gone.example.org/"))!.outcome).toBe("not_found");
    expect((await linkRow("https://guarded.example.org/"))!.outcome).toBe("bot_protected");
    expect((await linkRow("https://broken.example.org/"))!.outcome).toBe("server_error");

    // A HEAD that comes back ok skips the GET — the whole saving of asking that
    // way first. The three that did not come back ok were asked again properly.
    expect(asked).toContain("HEAD https://ok.example.org/");
    expect(asked).not.toContain("GET https://ok.example.org/");
    expect(asked).toContain("GET https://gone.example.org/");
  });

  it("🛑 refuses to fetch an address inside the box, and says why on the row", async () => {
    // The SSRF gate, at the level the report sees it: a planted link is listed,
    // is not fetched, and carries a word explaining the refusal. The fetch
    // policy itself — every shape, and a real redirect into loopback — is
    // tests/integration/content-links-fetch-policy.integration.test.ts.
    const actor = { id: staff.id, role: "superadmin" as const };
    await setPageBody(livePageId, '<p><a href="http://harbour-db:5432/">Planted</a></p>');
    await svc.persistScan(await svc.collectLinks(), new Date());

    const { impl, asked } = stubFetch({});
    await svc.checkOutstanding({ fetchImpl: impl, sleep: noSleep });

    expect(asked, "a refused address must not reach the fetcher at all").toEqual([]);
    const row = await linkRow("http://harbour-db:5432/");
    expect(row!.outcome).toBe("unreachable");
    expect(row!.blockReason).toBe("local_name");

    const [reported] = (await svc.brokenLinkReport(actor)).rows;
    expect(reported!.blockReason).toBe("local_name");
  });

  it("🛑 never re-fetches a member's website — it reads the monthly run's answer", async () => {
    const [member] = await db
      .insert(schema.members)
      .values({ email: "therapist@example.org", firstName: "Ada", lastName: "Lovelace", website: "https://therapist.example.org/" })
      .returning({ id: schema.members.id });
    const checkedAt = new Date("2026-09-02T06:00:00Z");
    await db.insert(schema.memberWebsiteChecks).values({
      memberId: member!.id,
      url: "https://therapist.example.org/",
      outcome: "broken",
      statusCode: 404,
      lastCheckedAt: checkedAt,
      consecutiveFailures: 2,
    });

    // The SAME address is also linked from a content page, which is the case
    // where a naive implementation would fetch it anyway.
    await setPageBody(livePageId, '<p><a href="https://therapist.example.org/">Ada</a></p>');

    await svc.persistScan(await svc.collectLinks(), new Date());
    await svc.readMemberWebsiteChecks(new Date());
    const { impl, asked } = stubFetch({});
    await svc.checkOutstanding({ fetchImpl: impl, sleep: noSleep });

    expect(asked, "the monthly run owns this address; nothing here may ask it again").toEqual([]);
    const row = await linkRow("https://therapist.example.org/");
    // `broken` + 404 becomes "Not found" — the detail the coarser check stored a
    // status code for, recovered.
    expect(row!.outcome).toBe("not_found");
    expect(row!.lastCheckedAt?.toISOString()).toBe(checkedAt.toISOString());

    const places = await db.select().from(schema.contentLinkOccurrences).where(eq(schema.contentLinkOccurrences.linkId, row!.id));
    expect(places.map((p) => p.source).sort()).toEqual(["member", "page"]);
    expect(places.find((p) => p.source === "member")!.sourcePath).toBe(`/people/${member!.id}`);
  });

  it("🛑 shows a website editor the member's address and not the member", async () => {
    // website_editor reaches "no member records at any level" (docs/roles.md),
    // and this report is the one screen that role reaches which touches People
    // data. The URL stays (it is public on the Find a therapist listing); the
    // person, and the link to their record, do not.
    const [member] = await db
      .insert(schema.members)
      .values({ email: "listed@example.org", firstName: "Cara", lastName: "Nolan", website: "https://cara.example.org/" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberWebsiteChecks).values({
      memberId: member!.id,
      url: "https://cara.example.org/",
      outcome: "broken",
      statusCode: 404,
      lastCheckedAt: new Date("2026-09-02T06:00:00Z"),
      consecutiveFailures: 1,
    });
    await svc.readMemberWebsiteChecks(new Date());

    const [asEditor] = (await svc.brokenLinkReport({ id: staff.id, role: "website_editor" })).rows;
    const editorPlace = asEditor!.places.find((p) => p.source === "member")!;
    expect(editorPlace.label).not.toContain("Cara");
    expect(editorPlace.label).not.toContain("Nolan");
    expect(editorPlace.path, "no route into the person record").toBeNull();
    expect(editorPlace.sourceId, "not even the id, which is the record's handle").not.toBe(member!.id);
    // The link itself is still the row, so the report still answers "is the
    // site sound" for the person whose job that is.
    expect(asEditor!.url).toBe("https://cara.example.org/");

    // Superadmin is the only other role that reaches this report at all
    // (`website` is `none` for every role but these two), and it may read
    // People — so it sees the record it is entitled to, unchanged.
    const [asAdmin] = (await svc.brokenLinkReport({ id: staff.id, role: "superadmin" })).rows;
    const adminPlace = asAdmin!.places.find((p) => p.source === "member")!;
    expect(adminPlace.label).toBe("Cara Nolan");
    expect(adminPlace.path).toBe(`/people/${member!.id}`);
  });

  it("asks a host one request at a time, however many links point at it", async () => {
    await setPageBody(
      livePageId,
      '<p><a href="https://one.example.org/a">a</a> <a href="https://one.example.org/b">b</a> <a href="https://one.example.org/c">c</a></p>',
    );
    await svc.persistScan(await svc.collectLinks(), new Date());

    // Count how many requests to this host are in flight at once. A cap of five
    // per host (the member check's rule) would leave links permanently
    // unchecked; the rule here is a GAP, so all three are asked, in turn.
    let inFlight = 0;
    let peak = 0;
    const impl = async (url: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return { status: 200, url, headers: { get: () => null }, text: () => Promise.resolve("") } as unknown as Response;
    };
    await svc.checkOutstanding({ fetchImpl: impl, sleep: noSleep });

    expect(peak).toBe(1);
    for (const path of ["a", "b", "c"]) expect((await linkRow(`https://one.example.org/${path}`))!.outcome).toBe("ok");
  });

  // ── The report and the mark ────────────────────────────────────────────────

  it("defaults to what needs attention, and a mark hides a row until the answer changes", async () => {
    const actor = { id: staff.id, role: "superadmin" as const };
    await setPageBody(livePageId, '<p><a href="https://ok.example.org/">Fine</a> <a href="https://guarded.example.org/">Guarded</a></p>');
    await svc.persistScan(await svc.collectLinks(), new Date());
    await svc.checkOutstanding({
      fetchImpl: stubFetch({ "https://ok.example.org/": { status: 200 }, "https://guarded.example.org/": { status: 403 } }).impl,
      sleep: noSleep,
    });

    const before = await svc.brokenLinkReport(actor);
    expect(before.rows.map((r) => r.url)).toEqual(["https://guarded.example.org/"]);
    expect(before.counts.attention).toBe(1);
    // A refusal is not broken, so the "broken" figure stays at nought.
    expect(before.counts.broken).toBe(0);

    const guarded = before.rows[0]!;
    await svc.markLink(actor, guarded.id, "bot_protected");

    const after = await svc.brokenLinkReport(actor);
    expect(after.rows).toHaveLength(0);
    expect(after.counts.silenced).toBe(1);
    expect(after.counts.attention).toBe(0);

    // The mark is on the record, with who and when.
    const withMarked = await svc.brokenLinkReport(actor, { includeSilenced: true });
    expect(withMarked.rows[0]!.mark).toBe("bot_protected");
    expect(withMarked.rows[0]!.markedByName).toBe("Office Staff");
    expect(withMarked.rows[0]!.silenced).toBe(true);

    // 🛑 The host is shut down. The mark was made against a REFUSAL, and this is
    // a 404 — so the row comes back rather than being silenced for ever.
    // Eight days on, so both links are stale enough to be re-asked. The stub
    // answers for BOTH: a missing stub rejects, which would make the working
    // link look unreachable and put a second row in the assertion below.
    await svc.checkOutstanding({
      now: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
      fetchImpl: stubFetch({ "https://guarded.example.org/": { status: 404 }, "https://ok.example.org/": { status: 200 } }).impl,
      sleep: noSleep,
    });
    const resurfaced = await svc.brokenLinkReport(actor);
    expect(resurfaced.rows.map((r) => r.url)).toEqual(["https://guarded.example.org/"]);
    expect(resurfaced.rows[0]!.silenced).toBe(false);
    expect(resurfaced.counts.broken).toBe(1);
  });

  it("🛑 the inline half of Check touches nothing but our own database", async () => {
    // The route runs `rescanContent` in the request and queues only the
    // fetching. If that split ever leaked, pressing the button would hold a
    // connection open for minutes AND put outbound traffic inside a request —
    // so this asserts the boundary rather than trusting the call graph.
    await setPageBody(livePageId, `<p><a href="https://never.example.org/">Never asked</a> <a href="#" data-page-id="${hiddenPageId}">Hidden</a></p>`);

    const before = Date.now();
    const scanned = await svc.rescanContent(new Date());
    expect(Date.now() - before, "the inline pass is database work, not network work").toBeLessThan(2000);

    expect(scanned.links).toBe(2);
    expect(scanned.resolved).toBe(1);
    // The internal link already has its answer; the external one is still
    // waiting for the queued pass, and says so rather than implying a verdict.
    expect((await linkRow(`page:${hiddenPageId}`))!.outcome).toBe("not_found");
    expect((await linkRow("https://never.example.org/"))!.outcome).toBe("unchecked");
    expect((await linkRow("https://never.example.org/"))!.lastCheckedAt).toBeNull();
  });

  it("the whole run works in one call, and the Reports index count matches the report", async () => {
    const actor = { id: staff.id, role: "superadmin" as const };
    await setPageBody(livePageId, `<p><a href="https://gone.example.org/">Gone</a> <a href="#" data-page-id="${hiddenPageId}">Hidden</a></p>`);

    const report = await svc.runContentLinkScan({
      fetchImpl: stubFetch({ "https://gone.example.org/": { status: 404 } }).impl,
      sleep: noSleep,
    });
    expect(report.links).toBe(2);
    expect(report.checked).toBe(1); // only the external one was fetched
    expect(report.resolved).toBe(1);

    const counts = await svc.brokenLinkCounts(actor);
    const full = await svc.brokenLinkReport(actor);
    expect(counts.attention).toBe(full.counts.attention);
    expect(counts.broken).toBe(2); // a 404 and an unpublished internal target
  });
});

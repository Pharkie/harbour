import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * NAMING THE PAGE A MEMBER WAS ON THEIR WAY TO — `services/destination-name.ts`.
 *
 * The completion page's onward link says where it goes, so the funnel's
 * stored `next` has to be turned into a
 * title. Two properties are worth a database to prove, and neither can be
 * checked by reading the function:
 *
 *  1. **It answers null rather than guessing.** A destination it cannot name
 *     draws NO link, and the three onward cards carry the member instead. A
 *     wrong name is worse than none — that is why there is no hand-kept map of
 *     labels for the code routes.
 *  2. **It reads through the same published gate as the page itself.** Naming a
 *     draft article would put an unpublished title on a member's screen and then
 *     send them to a 404. Each of the four shapes is asserted twice for this,
 *     once published and once not.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("destination names (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let destinationName: typeof import("../../src/services/destination-name.js")["destinationName"];

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    ({ destinationName } = await import("../../src/services/destination-name.js"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const yesterday = new Date(Date.now() - 86_400_000);
  const nextYear = new Date(Date.now() + 365 * 86_400_000);

  const issue = async (slug: string, title: string, publishedAt: Date | null): Promise<string> => {
    const [row] = await db.insert(schema.journalIssues).values({ slug, title, publishedAt }).returning({ id: schema.journalIssues.id });
    return row!.id;
  };

  const article = async (slug: string, title: string, publishedAt: Date | null): Promise<void> => {
    await db.insert(schema.journalArticles).values({ slug, title, publishedAt });
  };

  /** A page's stored content. `draft` is NOT NULL, so every row has one whether
   *  or not it has ever been published — which is the distinction under test. */
  const page = async (slug: string, heading: string, live: boolean): Promise<void> => {
    const { EMPTY_PAGE } = await import("../../src/lib/site-blocks.js");
    const content = { ...EMPTY_PAGE, title: heading, heading };
    await db.insert(schema.sitePages).values({ slug, draft: content, published: live ? content : null });
  };

  it("names a published journal article, and refuses one that is not published", async () => {
    await article("the-unsayable", "The unsayable in clinical practice", yesterday);
    await article("still-in-proof", "Still in proof", null);

    expect(await destinationName("/journal/the-unsayable")).toBe("The unsayable in clinical practice");
    expect(await destinationName("/journal/still-in-proof"), "a draft must not be named — the member would be sent to a 404").toBeNull();
  });

  it("🛑 an article whose publication date is in the future is not named either", async () => {
    // `articleIsPublic()` is `published_at <= now`, not `published_at is not
    // null` — an issue scheduled for next year is a real row with a real title.
    await article("next-years-issue", "Next year's issue", nextYear);
    expect(await destinationName("/journal/next-years-issue")).toBeNull();
  });

  it("names a journal ISSUE rather than reading 'issues' as an article slug", async () => {
    await issue("36-2", "Volume 36.2", yesterday);
    await issue("37-1", "Volume 37.1", null);

    expect(await destinationName("/journal/issues/36-2")).toBe("Volume 36.2");
    expect(await destinationName("/journal/issues/37-1")).toBeNull();
    // The listing page itself has no title of its own to read.
    expect(await destinationName("/journal/issues")).toBeNull();
  });

  it("names a published event, and refuses an unpublished one", async () => {
    await db.insert(schema.events).values([
      { slug: "heidegger-evening", title: "Heidegger in the consulting room", startsAt: nextYear, published: true },
      { slug: "not-announced", title: "Not announced yet", startsAt: nextYear, published: false },
    ]);

    expect(await destinationName("/events/heidegger-evening")).toBe("Heidegger in the consulting room");
    expect(await destinationName("/events/not-announced")).toBeNull();
  });

  it("🛑 the code routes under /events are not events, and are not named", async () => {
    // "/events/past" and "/events/recordings" have the shape of an event URL and
    // are `.astro` files. They fall through to the editable-page lookup, find
    // nothing, and end as null — which is the right answer, not an accident.
    expect(await destinationName("/events/past")).toBeNull();
    expect(await destinationName("/events/recordings")).toBeNull();
  });

  it("names an editable page by its heading, at any depth, and skips an unpublished one", async () => {
    await page("constitution", "The constitution", true);
    await page("about/governance", "How the Society is run", true);
    await page("draft-only", "Not live", false);

    expect(await destinationName("/constitution")).toBe("The constitution");
    expect(await destinationName("/about/governance"), "a nested page is one lookup, not a walk up the tree").toBe("How the Society is run");
    expect(await destinationName("/draft-only"), "an unpublished page is indistinguishable from one that never existed").toBeNull();
  });

  it("🛑 names one of the Journal's own pages at /journal/<one part>, where no article is", async () => {
    // The address is shared with the articles (lib/site-routes.ts,
    // SHARED_PREFIXES); the article route serves the page.
    await page("journal/about", "Existential Analysis Journal", true);
    expect(await destinationName("/journal/about")).toBe("Existential Analysis Journal");
  });

  it("🛑 the query string comes off before the lookup, and only before it", async () => {
    // The same trap `resolveInternal` documents in services/content-links.ts: a
    // link to "/contact?topic=Book and film reviews" is the page "/contact" with
    // an argument, and testing the whole string asks for a page nobody made.
    await page("find-us", "Find us", true);
    expect(await destinationName("/find-us?county=Devon")).toBe("Find us");
    expect(await destinationName("/find-us#directions")).toBe("Find us");
  });

  it("answers null for the root and for anything it cannot name", async () => {
    expect(await destinationName("/")).toBeNull();
    expect(await destinationName("/account/details"), "a code route draws no link rather than a guessed label").toBeNull();
    expect(await destinationName("/nothing-here")).toBeNull();
  });
});

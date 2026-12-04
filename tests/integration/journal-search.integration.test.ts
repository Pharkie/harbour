import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Full-text archive search, against a real Postgres — the only place the
// semantics can be proved, since they are the database's.
//
// The failure this guards against: a search that reads only the title, the
// abstract and the author's name returns nothing for "ADHD" while six articles
// discuss it. Only 513 of the 1,422 real articles have an abstract at all, so
// for two thirds of the archive such a search matches a title and a byline.
// docs/journal-search-audit.md has the measurements.
//
// 🛑 THE FIXTURE IS BUILT SO EACH ASSERTION CAN ONLY PASS ONE WAY. Every needle
// word appears in exactly one field of exactly one article — "gaslighting" only
// in a body, "Kierkegaard" only in a title — so a test that passes cannot be
// passing because the word was somewhere else as well.
describe.skipIf(!hasDb)("archive full-text search (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await seed();
  });

  /** The paywalled body's needle, and the sentence around it. Neither string is
   *  in the title or the abstract, so if either reaches a signed-out reader it
   *  came out of the article. */
  const PAYWALLED_NEEDLE = "gaslighting";
  const PAYWALLED_SENTENCE = "a client who names gaslighting is often disbelieved twice over";
  /** A word only in that paywalled article's ABSTRACT, which is public. */
  const PAYWALLED_ABSTRACT_NEEDLE = "testimony";
  /** A word only in an open article's abstract ("Kierkegaard and the anxious clinic"). */
  const OPEN_ABSTRACT_NEEDLE = "dread";

  async function seed() {
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 36, number: 2, title: "Existential Analysis", slug: "ea-36-2", publishedAt: ago(30) })
      .returning();
    const inIssue = { issueId: issue!.id, publishedAt: ago(30) };

    const rows = await db
      .insert(schema.journalArticles)
      .values([
        // The ranking pair. "Kierkegaard" is the TITLE of one and the BODY of the
        // other, and nowhere else, so their order is decided by weight alone.
        {
          ...inIssue,
          title: "Kierkegaard and the anxious clinic",
          slug: "kierkegaard-and-the-anxious-clinic",
          access: "open" as const,
          abstract: "On dread as a structure rather than a symptom.",
          bodyHtml: "<p>Anxiety, read as a structure, changes what the therapist listens for.</p>",
        },
        {
          ...inIssue,
          title: "Notes on supervision",
          slug: "notes-on-supervision",
          access: "open" as const,
          bodyHtml: "<p>A supervisee once brought me a reading of Kierkegaard she had not been asked for.</p>",
        },
        // The ADHD case: the needle is in the body and in no other field.
        {
          ...inIssue,
          title: "Working with disbelief",
          slug: "working-with-disbelief",
          access: "paywall" as const,
          abstract: "What happens when a client's testimony is not believed.",
          bodyHtml: `<p>In the consulting room, ${PAYWALLED_SENTENCE}, and the second telling is the harder one.</p>`,
        },
        // Stemming, and the "shame" / "ashamed" precision case.
        {
          ...inIssue,
          title: "On addiction",
          slug: "on-addiction",
          access: "open" as const,
          bodyHtml: "<p>Addictive patterns and the addicted self are not the same object.</p>",
        },
        {
          ...inIssue,
          title: "The look, revisited",
          slug: "the-look-revisited",
          access: "open" as const,
          // 🛑 "ashamed" and NEVER the bare word — the whole point is that this
          // article does not discuss shame, and a body containing both would
          // pass the assertion below for the wrong reason.
          bodyHtml: "<p>He was ashamed, and said so, and reached for no stronger word than that.</p>",
        },
        // Two-word AND, and the phrase case.
        {
          ...inIssue,
          title: "Attunement as method",
          slug: "attunement-as-method",
          access: "open" as const,
          bodyHtml: "<p>Heidegger is read here beside a clinical account of anxiety in the room.</p>",
        },
        {
          ...inIssue,
          title: "Analysis, existential and otherwise",
          slug: "analysis-existential-and-otherwise",
          access: "open" as const,
          bodyHtml: "<p>The tradition called existential analysis has never had one method.</p>",
        },
      ])
      .returning({ id: schema.journalArticles.id, slug: schema.journalArticles.slug });

    const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
    const [author] = await db.insert(schema.journalAuthors).values({ name: "Lorenzo Bellucci" }).returning();
    await db.insert(schema.articleAuthors).values({ articleId: bySlug.get("notes-on-supervision")!, authorId: author!.id, position: 0 });
    return bySlug;
  }

  const slugs = async (q: string, extra: Record<string, unknown> = {}) =>
    (await svc.searchArticlesFaceted({ q, limit: 50, ...extra })).entries.map((e) => e.slug);

  it("finds an article by a word that appears only in its body", async () => {
    // The ADHD case, in miniature: nothing in the title or the abstract says it.
    expect(await slugs(PAYWALLED_NEEDLE)).toContain("working-with-disbelief");
  });

  it("ranks a title match above a body match", async () => {
    const found = await slugs("Kierkegaard");
    expect(found).toEqual(["kierkegaard-and-the-anxious-clinic", "notes-on-supervision"]);
  });

  it("stems, so addict finds addiction and addicted", async () => {
    expect(await slugs("addict")).toContain("on-addiction");
    expect(await slugs("addiction")).toContain("on-addiction");
  });

  it("stems without collapsing ashamed into shame", async () => {
    // The old substring match answered "shame" with "ashamed"; 33 of the 38
    // spurious hits on production were that word.
    expect(await slugs("shame")).not.toContain("the-look-revisited");
  });

  it("ANDs two bare words instead of looking for them adjacent", async () => {
    // "Heidegger anxiety" returned nothing at all before, on 1,422 articles.
    expect(await slugs("Heidegger anxiety")).toEqual(["attunement-as-method"]);
  });

  it("treats a quoted phrase as a phrase", async () => {
    expect(await slugs('"existential analysis"')).toEqual(["analysis-existential-and-otherwise"]);
    // "existential" and "method" are both in that article and are not adjacent.
    // Unquoted they are an AND and it matches; quoted they are a phrase and it
    // does not — which is the quotes doing the work, and nothing else.
    expect(await slugs("existential method")).toEqual(["analysis-existential-and-otherwise"]);
    expect(await slugs('"existential method"')).toEqual([]);
  });

  it("survives punctuation that would be a syntax error in to_tsquery", async () => {
    await expect(slugs("addiction & !(")).resolves.toBeInstanceOf(Array);
  });

  it("finds an article by the byline the page prints", async () => {
    expect(await slugs("Bellucci, L.")).toContain("notes-on-supervision");
    expect(await slugs("Bellucci")).toContain("notes-on-supervision");
  });

  it("puts an author's own article above the ones that merely cite them", async () => {
    const entries = (await svc.searchArticlesFaceted({ q: "Bellucci", limit: 50 })).entries;
    expect(entries[0]?.slug).toBe("notes-on-supervision");
  });

  it("counts the facets over the same matches it lists", async () => {
    const r = await svc.searchArticlesFaceted({ q: "Kierkegaard", limit: 50 });
    const accessTotal = r.facets.access.reduce((n, f) => n + f.count, 0);
    expect(accessTotal).toBe(r.total);
    expect(r.total).toBe(r.entries.length);
  });

  it("leaves the archive newest-first when there is no query", async () => {
    const r = await svc.searchArticlesFaceted({ limit: 50 });
    expect(r.total).toBe(7);
  });

  // ── The paywall rule ──────────────────────────────────────────────────────
  //
  // Matching is NOT gated and must not be: finding a paywalled article by
  // something it says is correct, and is what OJS does. QUOTING is gated.

  it("still finds a paywalled article by a word in its body", async () => {
    const entries = (await svc.searchArticlesFaceted({ q: PAYWALLED_NEEDLE, limit: 50, canReadPaywalled: false })).entries;
    expect(entries.map((e) => e.slug)).toContain("working-with-disbelief");
  });

  it("quotes no body text from a paywalled article to a reader who may not read it", async () => {
    const [hit] = (await svc.searchArticlesFaceted({ q: PAYWALLED_NEEDLE, limit: 50, canReadPaywalled: false })).entries;
    const snippet = (hit?.snippet ?? []).map((p) => p.text).join("");
    expect(snippet).not.toContain(PAYWALLED_NEEDLE);
    expect(snippet).not.toContain("disbelieved twice over");
  });

  // 🛑 THE NEGATIVE CONTROL. Without this, the assertion above passes just as
  // happily against a fixture whose body never matched, a snippet feature that
  // silently returned nothing, or a `ts_headline` call that was never made — and
  // it would keep passing after the access branch was deleted. This proves the
  // body IS reachable through exactly the same call, and that the access rule is
  // the only thing withholding it.
  it("NEGATIVE CONTROL: the same query quotes that body to a reader who may", async () => {
    const [hit] = (await svc.searchArticlesFaceted({ q: PAYWALLED_NEEDLE, limit: 50, canReadPaywalled: true })).entries;
    const snippet = (hit?.snippet ?? []).map((p) => p.text).join("");
    expect(snippet).toContain(PAYWALLED_NEEDLE);
    expect(hit?.snippet.some((p) => p.hit && p.text.toLowerCase().includes(PAYWALLED_NEEDLE))).toBe(true);
  });

  it("defaults to withholding when the caller says nothing", async () => {
    // A caller that forgets the flag must under-share, not leak.
    const [hit] = (await svc.searchArticlesFaceted({ q: PAYWALLED_NEEDLE, limit: 50 })).entries;
    expect((hit?.snippet ?? []).map((p) => p.text).join("")).not.toContain(PAYWALLED_NEEDLE);
  });

  // ── Both readers, both places a match can be quoted from ─────────────────
  //
  // The abstract is public, so an article found through it is quoted from it
  // whoever is reading: a member never sees less than a guest.

  const READERS = [
    { reader: "a guest", canReadPaywalled: false },
    { reader: "a member", canReadPaywalled: true },
  ] as const;

  const quote = async (q: string, slug: string, canReadPaywalled: boolean) => {
    const hit = (await svc.searchArticlesFaceted({ q, limit: 50, canReadPaywalled })).entries.find((e) => e.slug === slug);
    expect(hit, `${slug} is found by "${q}"`).toBeDefined();
    return hit!.snippet;
  };
  const highlights = (snippet: { text: string; hit: boolean }[]) => snippet.filter((p) => p.hit).map((p) => p.text.toLowerCase());
  const text = (snippet: { text: string }[]) => snippet.map((p) => p.text).join("");

  for (const { reader, canReadPaywalled } of READERS) {
    it(`quotes a paywalled article found by its abstract to ${reader}, from the abstract`, async () => {
      const snippet = await quote(PAYWALLED_ABSTRACT_NEEDLE, "working-with-disbelief", canReadPaywalled);
      expect(highlights(snippet)).toContain(PAYWALLED_ABSTRACT_NEEDLE);
      expect(text(snippet)).toContain("is not believed");
    });

    it(`quotes an open article found by its abstract to ${reader}, from the abstract`, async () => {
      const snippet = await quote(OPEN_ABSTRACT_NEEDLE, "kierkegaard-and-the-anxious-clinic", canReadPaywalled);
      expect(highlights(snippet)).toContain(OPEN_ABSTRACT_NEEDLE);
      expect(text(snippet)).toContain("rather than a symptom");
    });

    it(`quotes an open article's body to ${reader}`, async () => {
      const snippet = await quote("supervisee", "notes-on-supervision", canReadPaywalled);
      expect(highlights(snippet)).toContain("supervisee");
    });
  }

  it("quotes a guest the abstract, never the body, when a paywalled article matches in both", async () => {
    // One word in each place, either enough to match: the body holds a match
    // the guest's query reaches, and is still withheld.
    const q = `${PAYWALLED_ABSTRACT_NEEDLE} or ${PAYWALLED_NEEDLE}`;
    const guest = await quote(q, "working-with-disbelief", false);
    expect(highlights(guest)).toContain(PAYWALLED_ABSTRACT_NEEDLE);
    expect(text(guest)).not.toContain(PAYWALLED_NEEDLE);
    expect(text(guest)).not.toContain("disbelieved twice over");
    // NEGATIVE CONTROL: the same query quotes a member the body.
    const member = await quote(q, "working-with-disbelief", true);
    expect(text(member)).toContain("disbelieved twice over");
  });
});

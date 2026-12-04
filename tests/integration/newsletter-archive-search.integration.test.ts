import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The newsletter in the archive search, against a real Postgres — the
// only place the semantics can be proved, since they are the database's.
//
// The Circular is members-only, so its snippets must not leak to people who are
// not signed in, while the listing itself stays public.
//
// 🛑 THE FIXTURE IS BUILT SO EACH ASSERTION CAN ONLY PASS ONE WAY. Every needle
// appears in exactly one page of exactly one issue, and the article needle
// appears in no issue at all — so a test that passes cannot be passing because
// the word was somewhere else as well.
describe.skipIf(!hasDb)("Newsletter search (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/newsletter-archive.js");
  let schema: typeof import("../../src/db/schema/index.js");

  /** In one page of one issue, and in no title and no other issue. */
  const ISSUE_NEEDLE = "haecceity";
  /** The words around it. If either reaches a signed-out reader, the
   *  members-only magazine leaked through the search box. */
  const ISSUE_SENTENCE = "the thisness of a particular thing";
  /** A word that is in no issue at all — the control for "did it match
   *  something, or does it match everything?" */
  const ABSENT_NEEDLE = "supercalifragilistic";

  const GATED_FOLDER = "11111111-1111-4111-8111-111111111111";
  const OPEN_FOLDER = "22222222-2222-4222-8222-222222222222";
  const GATED_ISSUE = "33333333-3333-4333-8333-333333333333";
  const OPEN_ISSUE = "44444444-4444-4444-8444-444444444444";
  const OLDER_ISSUE = "55555555-5555-4555-8555-555555555555";

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/newsletter-archive.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await seed();
  });

  const file = (id: string, folderId: string, title: string, sortOrder: number) => ({
    id,
    folderId,
    title,
    storageKey: `website/files/${id}/issue.pdf`,
    filename: "issue.pdf",
    contentType: "application/pdf",
    sizeBytes: 1024,
    sortOrder,
  });

  async function seed() {
    await db.insert(schema.siteFolders).values([
      // The real archive's shape: one members-only folder holding the issues.
      { id: GATED_FOLDER, name: "Newsletter back issues", membersOnly: true },
      // 🛑 AND A PUBLIC ONE, because `DocumentList` is shared with
      // /about/governance/policies and a gate that leaked outward would put
      // "Members only" on the Society's published policies. The same risk lives
      // here: this search must not report a public file as gated.
      { id: OPEN_FOLDER, name: "Policies", membersOnly: false },
    ]);
    await db
      .insert(schema.siteFiles)
      .values([
        file(GATED_ISSUE, GATED_FOLDER, "Newsletter, April 2019", 1),
        file(OLDER_ISSUE, GATED_FOLDER, "Newsletter, October 2013", 2),
        file(OPEN_ISSUE, OPEN_FOLDER, "Newsletter, Open sample", 3),
      ]);

    await db.insert(schema.hcIssuePage).values([
      // Page 1 is the cover: no needle. Page 3 carries it, so the result must
      // say page 3 and not page 1.
      { siteFileId: GATED_ISSUE, pageNumber: 1, text: "Newsletter April 2019. Cover." },
      { siteFileId: GATED_ISSUE, pageNumber: 2, text: "Notices, and the annual conference." },
      { siteFileId: GATED_ISSUE, pageNumber: 3, text: `A note on ${ISSUE_NEEDLE}: ${ISSUE_SENTENCE}, and what it asks of a therapist.` },
      // An empty page, as a full-page advertisement extracts. It is stored so
      // the page count is the issue's, not a count of pages carrying words.
      { siteFileId: GATED_ISSUE, pageNumber: 4, text: "" },
      { siteFileId: OLDER_ISSUE, pageNumber: 1, text: "Newsletter October 2013. Reading groups and book reviews." },
      { siteFileId: OPEN_ISSUE, pageNumber: 1, text: `An open issue that also discusses ${ISSUE_NEEDLE} freely.` },
    ]);
  }

  it("finds an issue by a word inside it, and names the page it is on", async () => {
    const r = await svc.searchNewsletterIssues(ISSUE_NEEDLE, { canOpen: true });
    const hit = r.hits.find((h) => h.fileId === GATED_ISSUE);
    expect(hit).toBeTruthy();
    // Every page counts, including one with no text.
    expect(hit?.pageCount).toBe(4);
    // The fragment is what makes a 44-page magazine usable as an answer.
    expect(hit?.page).toBe(3);
    expect(hit?.url).toBe(`/api/website/document/${GATED_ISSUE}#page=3`);

    const none = await svc.searchNewsletterIssues(ABSENT_NEEDLE, { canOpen: true });
    expect(none.total).toBe(0);
    expect(none.hits).toEqual([]);
  });

  // ── The members-only rule ────────────────────────────────────────────────
  //
  // Matching is NOT gated: the listing stays public and only the bytes need a
  // member. QUOTING is gated.
  it("names a members-only issue to anyone but quotes it only to a member, and leaves a public file quoted", async () => {
    const quoted = (hit: { snippet?: { text: string }[] } | undefined) => (hit?.snippet ?? []).map((p) => p.text).join("");

    const outsider = await svc.searchNewsletterIssues(ISSUE_NEEDLE, { canOpen: false });
    const gated = outsider.hits.find((h) => h.fileId === GATED_ISSUE);
    expect(gated, "matching is not gated").toBeTruthy();
    expect(gated?.membersOnly).toBe(true);
    expect(quoted(gated)).toBe("");

    // A caller that forgets the flag must under-share, not leak.
    const unsaid = (await svc.searchNewsletterIssues(ISSUE_NEEDLE)).hits.find((h) => h.fileId === GATED_ISSUE);
    expect(quoted(unsaid)).not.toContain(ISSUE_NEEDLE);

    // 🛑 THE NEGATIVE CONTROL. Same query, same fixture, one flag flipped: the
    // text IS reachable through the same call, so the access rule is the only
    // thing withholding it above.
    const member = (await svc.searchNewsletterIssues(ISSUE_NEEDLE, { canOpen: true })).hits.find((h) => h.fileId === GATED_ISSUE);
    expect(quoted(member)).toContain(ISSUE_NEEDLE);
    expect(quoted(member)).toContain("thisness");
    expect(member?.snippet.some((p) => p.hit && p.text.toLowerCase().includes(ISSUE_NEEDLE))).toBe(true);

    // 🛑 THE GATE MUST NOT LEAK OUTWARD EITHER: a file in a PUBLIC folder is
    // quoted to anyone.
    const open = outsider.hits.find((h) => h.fileId === OPEN_ISSUE);
    expect(open?.membersOnly).toBe(false);
    expect(quoted(open)).toContain(ISSUE_NEEDLE);
  });
});

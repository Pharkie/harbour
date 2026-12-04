import { describe, expect, it } from "vitest";

import { ojsArticleFromPath, parseUmamiTsv, planBackfill } from "../../src/lib/umami-backfill.js";

describe("ojsArticleFromPath", () => {
  it("maps an article's page and its galleys to the OJS submission id", () => {
    expect(ojsArticleFromPath("/ea/article/view/9826")).toEqual({ ojsId: 9826, landing: true });
    expect(ojsArticleFromPath("/ea/article/view/9826/")).toEqual({ ojsId: 9826, landing: true });
    expect(ojsArticleFromPath("/index.php/ea/article/view/9826")).toEqual({ ojsId: 9826, landing: true });
    expect(ojsArticleFromPath("/ea/article/view/9826/1234")).toEqual({ ojsId: 9826, landing: false });
    expect(ojsArticleFromPath("/ea/article/download/9826/1234")).toEqual({ ojsId: 9826, landing: false });
  });

  it("is null for every other address", () => {
    for (const p of ["/ea", "/ea/index", "/ea/issue/view/477", "/ea/article/view/some-slug", "/other/article/view/9826", "/ea/article/view/9826/1/2"]) {
      expect(ojsArticleFromPath(p), p).toBeNull();
    }
  });
});

describe("parseUmamiTsv", () => {
  it("reads mysql's batch output and refuses a malformed line", () => {
    expect(parseUmamiTsv("2026-07-05\t/ea/article/view/1\tview\t3\n\n2026-07-06\t/ea\tdownload\t1\n")).toEqual([
      { day: "2026-07-05", path: "/ea/article/view/1", kind: "view", n: 3 },
      { day: "2026-07-06", path: "/ea", kind: "download", n: 1 },
    ]);
    expect(() => parseUmamiTsv("2026-07-05\t/ea\tclick\t3")).toThrow(/Line 1/);
  });
});

describe("planBackfill", () => {
  const rows = parseUmamiTsv(
    [
      "2026-07-05\t/ea/article/view/9826\tview\t5",
      "2026-07-05\t/index.php/ea/article/view/9826\tview\t1",
      "2026-07-05\t/ea/article/view/9826\tdownload\t2",
      "2026-07-05\t/ea/article/view/9826/77\tview\t4",
      "2026-07-05\t/ea/article/view/9826/77\tdownload\t1",
      "2026-07-06\t/ea/issue/view/477\tdownload\t3",
      "2026-07-06\t/ea/issue/view/477\tview\t8",
      "2026-11-02\t/ea/article/view/9826\tview\t9",
    ].join("\n"),
  );

  it("folds rows into one article-day, page views from the article's page only", () => {
    const plan = planBackfill(rows);
    expect(plan.days).toEqual([
      { ojsId: 9826, day: "2026-07-05", pageViews: 6, downloads: 3 },
      { ojsId: 9826, day: "2026-11-02", pageViews: 9, downloads: 0 },
    ]);
    expect(plan.galleyViewerViews).toBe(4);
    expect(plan.unmatched.get("/ea/issue/view/477")).toEqual({ views: 8, downloads: 3 });
  });

  it("leaves out the day given as --until and after", () => {
    expect(planBackfill(rows, "2026-11-02").days.map((d) => d.day)).toEqual(["2026-07-05"]);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import { CommitteeBadges } from "../../src/admin/member/CommitteeBadges";

// A person's committee posts are one badge each, never one joined chip, and
// each badge names the post and whether it is ExCo or Subcommittee.

const html = (committee: { title: string; grouping: string }[]) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <CommitteeBadges committee={committee} />
    </MemoryRouter>,
  );
// The visible words of each badge: markup (the icon) stripped.
const badges = (h: string) => [...h.matchAll(/<a [^>]*data-committee-badge[^>]*>(.*?)<\/a>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""));

describe("committee badges", () => {
  it("two posts draw two badges, each with its own group", () => {
    const h = html([
      { title: "Treasurer", grouping: "exec" },
      { title: "Journal", grouping: "subcommittee" },
    ]);
    expect(badges(h)).toEqual(["Treasurer · ExCo ↗", "Journal · Subcommittee ↗"]);
  });

  it("a subcommittee-only holder still gets a badge", () => {
    expect(badges(html([{ title: "Bursaries", grouping: "subcommittee" }]))).toEqual(["Bursaries · Subcommittee ↗"]);
  });

  it("each badge starts with an icon chosen by its group, and no star", () => {
    const h = html([
      { title: "Treasurer", grouping: "exec" },
      { title: "Journal", grouping: "subcommittee" },
    ]);
    expect(h).toContain('data-committee-icon="exec"');
    expect(h).toContain('data-committee-icon="subcommittee"');
    expect(h).toContain('aria-hidden="true"');
    expect(h).not.toContain("★");
  });

  it("each badge is a full tap target linking to the committee page", () => {
    const h = html([{ title: "Chair", grouping: "exec" }]);
    expect(h).toContain('href="/committee"');
    expect(h).toContain("hm-control");
  });

  it("no posts, no badges", () => {
    expect(badges(html([]))).toEqual([]);
  });
});

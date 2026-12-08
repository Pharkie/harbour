// How a committee post is named on a badge: the post, then which part of the
// committee it sits in. One badge per post a person holds, never a joined list.

/** The word beside a post's title: "ExCo" for the executive, "Subcommittee"
 *  for the subcommittees and volunteer roles. */
export function committeeGroupWord(grouping: string): string {
  return grouping === "exec" ? "ExCo" : "Subcommittee";
}

/** The text of one badge, e.g. "★ Treasurer · ExCo". */
export function committeeBadgeText(post: { title: string; grouping: string }): string {
  return `★ ${post.title} · ${committeeGroupWord(post.grouping)}`;
}

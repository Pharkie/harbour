// Crossref DOI state: one name per state, used by the issue's article rows, the
// issue's own DOI and the article record alike. The name carries "DOI" because a
// list row does not: a green "Registered" beside an article title would read as
// the article being registered.
export const DOI_TAG_CLASS: Record<string, string> = {
  assigned: "tag-warn",
  submitted: "",
  registered: "tag-good",
  error: "tag-bad",
  stale: "tag-warn",
};

export const DOI_TAG: Record<string, string> = {
  assigned: "DOI assigned",
  submitted: "DOI submitted",
  registered: "DOI registered",
  error: "DOI error",
  stale: "DOI stale",
};

/**
 * Did this issue come from OJS, which mints and deposits its own issue DOI?
 *
 * 🛑 THE ONE COPY OF THIS RULE. The service refuses to mint on it and the admin
 * screen explains itself on it; two copies would let the button and the guard
 * disagree, which is a button that fails when pressed.
 *
 * A blank DOI on such an issue does NOT mean there is none — it means the
 * one-off backfill has not been re-run since OJS published it. That is what
 * happened to 37.2. See assignIssueOwnDoi in services/doi.ts.
 */
export const isOjsBornIssue = (sourceRef: string | null | undefined): boolean => Boolean(sourceRef?.startsWith("ojs:issue:"));

/** The short tag for one article or issue, including the two no-status cases. */
export const doiTag = (a: { doi: string | null; doiStatus: string | null }): string =>
  a.doiStatus ? (DOI_TAG[a.doiStatus] ?? a.doiStatus) : a.doi ? "DOI assigned" : "No DOI";

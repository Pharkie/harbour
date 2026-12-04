// Shared facet-rail core — the single source of truth for facet behaviour across
// BOTH Harbour (the React admin, src/admin/ListLayout.tsx) and the public site
// (the Astro SSR rails on /find-a-therapist and /journal). The two render in different
// frameworks (React island vs SSR, no-JS-first — see D1), so they can't share one
// component, but they share THIS logic so the rules can't drift apart. See the
// house rule in docs/facets.md.

// A facet dimension shows at most this many options, then a "More (N)" expander
// reveals the rest, so a long facet can't run off the bottom of the rail.
//
// This is the DEFAULT, not the only value: a rail sets its own via `facetView`'s
// `limit` (the public directory shows three, so its rail stays shorter than its
// own results). Admin lists, the journal rail and the profile form's checkbox
// groups all take the default.
export const FACET_LIMIT = 10;

export type FacetOption = { value: string; label: string; count: number; selected: boolean };

/** Per-instance shape of one group's cap. Every field has a default, so a caller
 *  that wants the house standard passes nothing. */
export type FacetViewOptions = {
  /** Expander already open — show everything, hide nothing. */
  open?: boolean;
  /** Options visible before the expander. Default `FACET_LIMIT`. */
  limit?: number;
  /**
   * How many options the expander must hide to be worth rendering at all.
   * Default 1 (any overflow gets an expander), which is the admin/form standard.
   *
   * 🛑 The expander OCCUPIES the row an option would have used, so a "More (1)"
   * or "More (2)" costs the reader a click and saves them nothing — it is a
   * worse rail than simply showing the one or two options. Set this to 3 and a
   * group of `limit + 2` or fewer just shows them all.
   */
  minHidden?: number;
};

// The options worth showing at all: a non-zero count, or already ticked (a ticked
// option whose count dropped to 0 under other filters must stay, to be untickable).
export function liveFacetOptions<T extends { count: number; selected: boolean }>(options: T[]): T[] {
  return options.filter((o) => o.count > 0 || o.selected);
}

/** Why a group is allowed to render on a single option. See `facetGroupRenders`. */
export type FacetGroupVisibility = {
  /**
   * This group is somebody's WORK QUEUE, so one is the interesting number.
   * Default false — every ordinary group keeps the ≤1 rule.
   */
  workQueue?: boolean;
};

/**
 * Does this group render at all?
 *
 * The house rule (docs/facets.md, rule 3) is that a group with ≤1 usable option
 * doesn't render: with only one option there is nothing to choose BETWEEN, so
 * the control filters the list down to what a reader can already see and costs a
 * row of rail to say so.
 *
 * 🛑 HERE RATHER THAN IN THE TWO COMPONENTS. This file is meant to be the one
 * place the facet rules live: the admin rail is React and the public rail is
 * Astro SSR, so they cannot share a component, which is exactly why they have
 * to share the logic. Two copies of a rule is a rule that can disagree with
 * itself.
 *
 * 🛑 THE EXCEPTION: A WORK QUEUE RENDERS ON ONE. The reason the general rule
 * gives, "nothing to choose between", is an argument about FILTERING, and a
 * work queue is not there to filter. It is there to say *there is one waiting*.
 * People's Applications group is the case: a single applicant is one live
 * option, and hiding the group on it would hide the queue the membership
 * secretary works from, the harder to find the emptier it gets. Zero still
 * hides it, because zero is the honest "nothing waiting" and a control reading
 * nought is a control that has to be explained (the note at the group itself).
 *
 * 🛑 AND A GROUP HOLDING A TICK ALWAYS RENDERS, however few live options it
 * has: a filter you cannot see is a filter you cannot clear (docs/facets.md
 * rule 3).
 */
export function facetGroupRenders<T extends { count: number; selected: boolean }>(options: T[], { workQueue = false }: FacetGroupVisibility = {}): boolean {
  const live = liveFacetOptions(options);
  return live.some((o) => o.selected) || live.length >= (workQueue ? 1 : 2);
}

/**
 * Rail order for a group that sorts by weight rather than by its option list:
 * most members first, then A→Z.
 *
 * The alphabetical tiebreak is what makes it STABLE — half the directory's
 * facets sit on clustered counts (six areas of experience within four members of
 * each other), and without a deterministic second key the same data could render
 * in two different orders. Sort the whole live list with this BEFORE the cap
 * splits it, so the tail behind "More" stays count-ordered too.
 */
export function byCountDesc<T extends { count: number; label: string }>(a: T, b: T): number {
  return b.count - a.count || a.label.localeCompare(b.label);
}

/**
 * Split a group's options into the always-visible head and the rest hidden behind
 * "More": the first `limit`, plus any ticked option past the cut (so a selection
 * is never hidden). When `open`, everything is visible. Pass the already-live
 * options (liveFacetOptions) in.
 *
 * `minHidden` is the escape hatch from a pointless expander: if the split would
 * hide fewer than that many options, the group shows all of them instead and
 * returns no hidden tail — so the caller renders no expander without having to
 * know the rule. Note this is measured on the FINAL hidden count, after ticked
 * options past the cut have been pulled back up: three of five overflow options
 * ticked leaves two to hide, and two is not worth a "More (2)".
 */
export function facetView<T extends { selected: boolean }>(
  options: T[],
  { open = false, limit = FACET_LIMIT, minHidden = 1 }: FacetViewOptions = {},
): { visible: T[]; hidden: T[] } {
  if (open) return { visible: options, hidden: [] };
  const past = options.slice(limit);
  const hidden = past.filter((o) => !o.selected);
  if (hidden.length < minHidden) return { visible: options, hidden: [] };
  return { visible: [...options.slice(0, limit), ...past.filter((o) => o.selected)], hidden };
}

/** Lower case, accents off: "Émigré" and "emigre" are the same search. */
const folded = (s: string): string => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Does this label answer a search typed inside a group? Every word typed has
 *  to appear somewhere in it, in any order, ignoring case and accents, so
 *  "2025 spring" finds "Spring lecture (2025)". A blank search matches all. */
export function facetOptionMatches(label: string, query: string): boolean {
  const words = folded(query).split(/\s+/).filter(Boolean);
  const hay = folded(label);
  return words.every((w) => hay.includes(w));
}

/**
 * The options a search typed inside a group leaves on the rail: the ones that
 * match, and every ticked one whether it matches or not, because a filter you
 * cannot see is a filter you cannot clear (docs/facets.md rule 3). The cap
 * (`facetView`) applies to what is left, as to any list of options.
 */
export function facetSearch<T extends { label: string; selected: boolean }>(options: T[], query: string): T[] {
  if (!query.trim()) return options;
  return options.filter((o) => o.selected || facetOptionMatches(o.label, query));
}

// One hyphen slug helper, shared by the journal-article and event slug
// minting. Lower-cases, folds runs of non-alphanumerics to a single hyphen,
// trims hyphens, caps at 80; returns `fallback` for an empty result. (Category
// keys use a different, underscore style and keep their own.)
//
// 🛑 THIS IS FOR MINTING AN ADDRESS FROM CONTENT, NOT FROM A NAME A PERSON
// TYPED. It does not fold accents and it splits on an apostrophe, so
// "Reviewer's guidelines" comes out `reviewer-s-guidelines` — invisible on an
// article slug nobody reads and wrong in a box that fills itself as somebody
// types. `slugFromName` below is the one for that, and the two are apart on
// purpose: changing this one would rewrite the slug of every article and event
// whose title carries a é or an apostrophe.
export function slugify(s: string, fallback = ""): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || fallback;
}

/**
 * A slug from a name somebody typed, for a box that fills itself as they type.
 *
 * 🛑 ONE FUNCTION FOR EVERY SCREEN THAT SUGGESTS A SLUG ("New page", "Add a
 * tier"), so the same act suggests the same address everywhere:
 * `students-tier` for *Student's tier* on both, never `student-s-tier` on one.
 * `max` is the only difference between callers.
 *
 * 🛑 CLIENT-SAFE AND SHARED ON PURPOSE, which is why it is in `lib/`. Both
 * screens fill the slug box in the browser and both services re-derive the slug
 * from whatever arrives; two implementations would mean the box could show one
 * slug and the database store another.
 *
 * Lowercase, accents folded, apostrophes closed up, everything else to single
 * hyphens, trimmed. Empty in, empty out: the caller decides whether that is an
 * error (`createTier` does).
 *
 * @param max Cap the result at this many characters, trimming a hyphen the cut
 *   leaves behind. Uncapped when omitted — a page's address has no column limit
 *   worth enforcing here, and `isValidSlug` is what judges it.
 */
export function slugFromName(name: string, max?: number): string {
  const slug = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    // 🛑 AN APOSTROPHE JOINS A WORD RATHER THAN SPLITTING IT, straight or
    // curly: "Reviewer's guidelines" becomes `reviewers-guidelines`, not
    // `reviewer-s-guidelines`.
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return max === undefined ? slug : slug.slice(0, max).replace(/-+$/g, "");
}

/** True for the actual "Book Reviews" section, but NOT the "Book Reviews
 *  Editorial" (an editorial *about* the reviews, not a review). Gates the
 *  reviewed-work ("Review of: …") box, which a plain /book review/ test
 *  would show on the book-reviews editorial too. */
export function isBookReviewSection(title: string | null | undefined): boolean {
  const t = title ?? "";
  return /book\s*review/i.test(t) && !/editorial/i.test(t);
}

/** A section's title as a filter label, in sentence case ("Book reviews").
 *  The title itself stays as the journal holds it: it is the filter's value
 *  and the heading in an issue's contents. A word in capitals throughout
 *  (an acronym) keeps its capitals. */
export function sectionLabel(title: string): string {
  return title
    .split(" ")
    .map((w, i) => (i === 0 || w.length < 2 || w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(" ");
}

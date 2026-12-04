// Pure helpers for the print captions on admin lists (no DB/env), so the wording
// is testable and identical across People, Segments and event bookings.
//
// Why this exists at all: the filters that produced a list live in controls that
// `print:hidden` strips from the printout. Without something replacing them, every
// filtered list prints as an unlabelled column of names, and "these 40 people" and
// "everyone" are indistinguishable on paper. See admin/Print.tsx.

export type FilterPart = { label: string; values: string[] };

/**
 * One line per filter dimension that's actually in force, e.g.
 * `["Membership: Student member, UK member", "Country: United Kingdom"]`.
 *
 * With nothing filtered it returns an explicit "no filters" line rather than an
 * empty array. Silence would be read as "the filters just didn't print", and the
 * difference between a complete list and a narrowed one is the whole reason
 * someone checks a printed sheet.
 */
export function filterSummary(parts: FilterPart[], emptyLabel = "No filters — every row in the list"): string[] {
  const lines = parts.filter((p) => p.values.length > 0).map((p) => `${p.label}: ${p.values.join(", ")}`);
  return lines.length > 0 ? lines : [emptyLabel];
}

/**
 * "40 of 722 people" when a filter is narrowing, "722 people" when it isn't.
 *
 * The denominator is the point: a printed count with no total behind it reads as
 * the whole membership, which is how a filtered sheet gets quoted at a meeting as
 * if it were everyone.
 */
export function countLine(shown: number, total: number, noun: string, pluralNoun = `${noun}s`): string {
  const word = shown === 1 ? noun : pluralNoun;
  return shown === total ? `${shown} ${word}` : `${shown} of ${total} ${pluralNoun}`;
}

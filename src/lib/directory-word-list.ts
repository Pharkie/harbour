/**
 * 🛑 FIND A THERAPIST'S OTHER WORDS (docs/find-a-therapist-spec.md, 1.3; the maintainer's
 * ruling 5, 4 Nov 2026). The fleet edits this file on the committee's request;
 * there is no Harbour screen for it.
 *
 * Each line is a set of equivalents, and it works both ways: typing any of them
 * finds any of them, across the same text fields as any other word (name,
 * trading name, accreditation, languages, bio). An entry of several words is a
 * phrase: its words next to each other, in that order.
 */
export const DIRECTORY_WORD_LIST: readonly (readonly string[])[] = [
  ["sexuality", "sexual orientation", "LGBT"],
  ["grief", "bereavement"],
];

/**
 * Split a journal author's one stored name into given names and family name,
 * for citations and Crossref deposits.
 *
 * Harbour holds one name per author (`journal_authors.name`), written as it is
 * printed. The family name is the LAST word, with any particles directly before
 * it ("van", "de", "Du", "Le" ...), so "Ana Maria Holt" is Holt, "Lee T.K.
 * Chan" is Chan, "Anna van Dalen" is van Dalen and "Ursula K. Le Guin" is
 * Le Guin. A leading title ("Dr") is left out, a trailing "Jr" or "III" is the
 * suffix, and a single word is a family name with no given name.
 *
 * It cannot know a family-name-first order ("Li Wei") or a two-word family
 * name without a particle ("Clara Hale Brook" splits as Brook, which is how
 * an article's own JATS usually splits it too). Names the rule splits wrongly,
 * and which a general rule must not catch ("ver" is not a particle elsewhere),
 * are the site configuration's `journal.namesSplitByHand`, read first; so is a
 * name printed family name first, which reaches here as a byline's printed
 * name.
 */

import { siteConfig } from "../site/config.js";
import { NAME_TITLES } from "./member-name.js";

export type AuthorName = { given: string; family: string; suffix: string };

const PARTICLES = new Set([
  "van", "von", "de", "du", "da", "di", "del", "della", "der", "den", "des", "dos", "das", "do",
  "la", "le", "ten", "ter", "op", "zu", "af", "al", "bin", "ibn", "st", "st.",
]);
const SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv"]);

/** Two-word family names the rule above would cut to their last word, and
 * names printed family name first: the site configuration's list. */
const SPLIT_BY_HAND: ReadonlyMap<string, { given: string; family: string }> = new Map(
  Object.entries(siteConfig.journal.namesSplitByHand ?? {}).map(([name, split]) => [name.normalize("NFC"), split]),
);

export function splitAuthorName(name: string): AuthorName {
  const byHand = SPLIT_BY_HAND.get(name.trim().replace(/\s+/g, " ").normalize("NFC"));
  if (byHand) return { ...byHand, suffix: "" };
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && NAME_TITLES.includes(words[0]!.replace(/\.$/, "").toLowerCase())) words.shift();
  let suffix = "";
  if (words.length > 2 && SUFFIXES.has(words[words.length - 1]!.replace(/,$/, "").toLowerCase())) {
    suffix = words.pop()!;
    words[words.length - 1] = words[words.length - 1]!.replace(/,$/, "");
  }
  if (words.length <= 1) return { given: "", family: words[0] ?? "", suffix };
  // Particles join the family name, but the first word always stays given.
  let start = words.length - 1;
  while (start > 1 && PARTICLES.has(words[start - 1]!.toLowerCase())) start--;
  return { given: words.slice(0, start).join(" "), family: words.slice(start).join(" "), suffix };
}

/**
 * Initials of the given names, each followed by a full stop: "Amir Ivo" is
 * "A. I.", and initials written together count one each, with or without
 * dots: "T.P." and "JD" are "T. P." and "J. D.".
 */
export function initialsOf(given: string): string {
  return given
    .split(/[\s-]+/)
    .filter(Boolean)
    .flatMap((g) => {
      const bare = g.replace(/\./g, "");
      const runOfInitials = /\..+/.test(g) || (bare.length <= 3 && bare === bare.toUpperCase() && /^\p{Lu}+$/u.test(bare));
      return runOfInitials ? [...bare].map((c) => `${c.toUpperCase()}.`) : [`${g[0]!.toUpperCase()}.`];
    })
    .join(" ");
}

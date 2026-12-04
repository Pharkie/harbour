// Deterministic monogram avatar: a brand-tinted circle + initials, varied per
// person so the directory reads as a gallery of individuals rather than
// identical greys. The fallback for a member with no photo. Pure + seedable so
// the same person always gets the same colour in the list, profile and map.

import { withoutTitle } from "./member-name.js";

export function initialsOf(first: string, last: string): string {
  return `${(first[0] ?? "").toUpperCase()}${(last[0] ?? "").toUpperCase()}`;
}

/**
 * The monogram for a RESOLVED name (`nameOf`), not the dying first/last pair:
 * reaching for the halves to draw a circle is how a display path keeps the
 * pair alive.
 *
 * First letter of the first word and of the last, so a mononym gives one letter
 * rather than a doubled one. A word that doesn't start with a letter is not a
 * word here: "CEC College (UKCP)" is "CC", not "C(". A leading title is not a
 * name either: "Dr Ada Nkemelu" is "AN" (lib/member-name.ts).
 */
export function initialsFromName(name: string): string {
  const parts = withoutTitle(name).split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  if (parts.length === 0) return "";
  const first = parts[0]![0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}

// FNV-1a hash → a stable hue from the seed (use the member id). Saturation and
// lightness are held in a muted, warm range so light initials stay legible on a
// deep tint and the whole grid feels of a piece rather than a rainbow.
export function avatarColors(seed: string): { bg: string; fg: string } {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = (h >>> 0) % 360;
  return { bg: `hsl(${hue} 30% 33%)`, fg: `hsl(${hue} 42% 91%)` };
}

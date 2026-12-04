/**
 * FIND A THERAPIST'S SUGGESTIONS WHILE TYPING (docs/find-a-therapist-spec.md, 1.5).
 *
 * Up to three groups, Places, Therapists and Topics, at most 8 rows (5 on a
 * phone). Places are UK only: the known areas (lib/directory-known-places.ts)
 * and postcodes.io's UK place list and postcodes, asked through Harbour, so no
 * keystroke reaches a third party from the visitor's browser. Nothing abroad
 * (Nominatim forbids autocomplete). When postcodes.io does not answer there is
 * no Places group at all; Therapists and Topics still show.
 *
 * 🛑 THE FIRST PLACES ROW IS WHAT ENTER WOULD CHOOSE. Places are ordered as
 * the search's own ranking orders them (2.1): a place named exactly by the
 * words first, then kind (country, nation, county, city, council, town ...),
 * then population. A row below the first carries the choice key of "Other
 * places called …", so taking it opens that place and not the ranking's first.
 */
import { DIRECTORY_WORD_LIST } from "../lib/directory-word-list.js";
import { knownAreas, knownAreaTitle } from "../lib/directory-known-places.js";
import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, SPECIALIST_TRAINING_OPTIONS } from "../lib/directory-fields.js";
import {
  KIND_ORDER,
  fold,
  matchesListing,
  nameWordsOf,
  placeLineName,
  postcodeInQuery,
  searchWords,
  type PlaceCandidate,
  type PlaceKind,
  type SearchText,
} from "../lib/directory-search.js";
import { placeChoiceKey } from "./directory-places.js";

export type SuggestionGroup = "places" | "therapists" | "topics";

/** One row: what it says, where in it the typed words are (shown plain, the
 *  rest bold), and the search it runs. */
export type Suggestion = { label: string; typedAt: number; typedLen: number; q: string; place?: string };

export type Suggestions = { places: Suggestion[] | null; therapists: Suggestion[]; topics: Suggestion[] };

/** The most rows a list shows: 8 on a computer, 5 on a phone. */
export const SUGGESTION_ROWS = { wide: 8, phone: 5 } as const;

/** Each group's own ceiling before the list's limit trims the longest. */
const GROUP_MAX: Record<SuggestionGroup, number> = { places: 4, therapists: 3, topics: 2 };

type Person = { name: string; first: string; last: string; text: SearchText };

/** Where `typed` starts a word of `label`, or -1. */
function wordStartAt(label: string, typed: string): number {
  const l = fold(label);
  const t = fold(typed);
  if (!t) return -1;
  for (let i = l.indexOf(t); i >= 0; i = l.indexOf(t, i + 1)) {
    if (i === 0 || !/[a-z0-9]/.test(l[i - 1]!)) return i;
  }
  return -1;
}

const row = (label: string, typed: string, q: string, place?: string): Suggestion => {
  const at = Math.max(0, wordStartAt(label, typed));
  return { label, typedAt: at, typedLen: wordStartAt(label, typed) >= 0 ? fold(typed).length : 0, q, ...(place ? { place } : {}) };
};

type PlaceRow = { label: string; q: string; place?: string; exact: boolean; kind: PlaceKind; population: number };

/** The Places group, or null when postcodes.io gave no answer. */
export function placeSuggestions(typed: string, ukPlaces: PlaceCandidate[] | null, postcodes: string[] | null): Suggestion[] | null {
  if (ukPlaces === null || postcodes === null) return null;
  const words = searchWords(typed);
  const key = words.join(" ");
  if (!key) return [];
  // No places abroad as you type (spec 1.5): the list's countries are for a
  // search typed whole, so only the United Kingdom itself is offered.
  const known = knownAreas()
    .filter(([name, kind]) => name.startsWith(key) && (kind !== "country" || name === "united kingdom"))
    .map(([name, kind]): PlaceRow => ({ label: knownAreaTitle(name), q: knownAreaTitle(name), exact: name === key, kind, population: Number.MAX_SAFE_INTEGER }));
  const knownNames = new Set(known.map((k) => fold(k.label)));
  // A London suburb a borough of its name holds ("Richmond" in Richmond upon
  // Thames) is that borough's row; a listed name already on the known list is it.
  const listed = ukPlaces.filter(
    (p) =>
      !knownNames.has(fold(p.name)) &&
      !known.some(
        (k) =>
          p.kind === "suburb" &&
          k.kind === "council" &&
          fold(k.label).startsWith(`${fold(p.name)} `) &&
          [fold(k.label), "london", "greater london"].includes(fold(p.county ?? "")),
      ),
  );
  const listRows = listed.map((p): PlaceRow & { cand: PlaceCandidate } => {
    const label = placeLineName(p, listed);
    const named = p.county && label === p.name && fold(p.county) !== fold(p.name) ? `${p.name}, ${p.county}` : label;
    return { cand: p, label: named, q: p.name, exact: fold(p.name) === key, kind: p.kind, population: p.population ?? 0 };
  });
  const ordered = [...known, ...listRows].sort(
    (a, b) => Number(b.exact) - Number(a.exact) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.population - a.population,
  );
  // Below the first, a listed place opens itself, by the search's "Other
  // places called …" key: "Richmond, North Yorkshire" is not the Richmond the
  // word alone chooses. A key the search does not know falls back to its first.
  const out = ordered.map((r, i) => {
    const choose = i > 0 && "cand" in r ? placeChoiceKey((r as PlaceRow & { cand: PlaceCandidate }).cand) : undefined;
    return row(r.label, typed.trim(), r.q, choose);
  });
  const pcs = postcodes.map((pc) => row(pc, typed.trim(), pc));
  // A postcode typed is a postcode search: its rows first.
  return postcodeInQuery(typed) || /^[a-z]{1,2}\d/i.test(typed.trim()) ? [...pcs, ...out] : [...out, ...pcs];
}

/** Listed people whose name the words begin: every word but the last whole,
 *  the last the start of a name word. */
export function therapistSuggestions(typed: string, people: readonly Person[]): Suggestion[] {
  const words = searchWords(typed);
  if (words.length === 0) return [];
  const last = words[words.length - 1]!;
  const before = words.slice(0, -1);
  return people
    .filter((m) => {
      const own = nameWordsOf(m);
      return before.every((w) => own.has(w)) && [...own].some((w) => w.startsWith(last));
    })
    .sort((a, b) => a.last.localeCompare(b.last) || a.first.localeCompare(b.first))
    .map((m) => row(m.name, last, m.name));
}

/** The committee's words and the Society's topics that the words begin and
 *  somebody listed matches. */
export function topicSuggestions(typed: string, people: readonly Person[]): Suggestion[] {
  const t = searchWords(typed).join(" ");
  if (!t) return [];
  const topics = [...new Set([...DIRECTORY_WORD_LIST.flat(), ...AREAS_OF_EXPERIENCE_OPTIONS, ...ALSO_TRAINED_IN_OPTIONS, ...SPECIALIST_TRAINING_OPTIONS])];
  return topics
    .filter((topic) => wordStartAt(topic, t) >= 0 && people.some((m) => matchesListing(m.text, topic)))
    .map((topic) => {
      const label = topic === topic.toLowerCase() ? topic.charAt(0).toUpperCase() + topic.slice(1) : topic;
      return row(label, t, topic);
    });
}

/** The three groups, trimmed to `limit` rows: each to its own ceiling, then
 *  the longest group loses a row until the list fits. */
export function trimSuggestions(s: Suggestions, limit: number): Suggestions {
  const groups: SuggestionGroup[] = ["places", "therapists", "topics"];
  const take: Record<SuggestionGroup, number> = {
    places: Math.min(s.places?.length ?? 0, GROUP_MAX.places),
    therapists: Math.min(s.therapists.length, GROUP_MAX.therapists),
    topics: Math.min(s.topics.length, GROUP_MAX.topics),
  };
  // Room left by a short group goes to the others, in order.
  let spare = limit - groups.reduce((n, g) => n + take[g], 0);
  for (const g of groups) {
    if (spare <= 0) break;
    const more = Math.min(spare, (g === "places" ? (s.places?.length ?? 0) : s[g].length) - take[g]);
    take[g] += more;
    spare -= more;
  }
  while (groups.reduce((n, g) => n + take[g], 0) > limit) {
    const g = groups.reduce((a, b) => (take[b] > take[a] ? b : a));
    take[g]--;
  }
  return {
    places: s.places === null ? null : s.places.slice(0, take.places),
    therapists: s.therapists.slice(0, take.therapists),
    topics: s.topics.slice(0, take.topics),
  };
}

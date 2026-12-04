import { ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, SPECIALIST_TRAINING_OPTIONS } from "../lib/directory-fields.js";
import {
  DIRECTORY_WORD_LIST,
  boundaryOf,
  chooseReading,
  didYouMean,
  fold,
  isMinorPlace,
  matchesListing,
  personNamed,
  postcodeInQuery,
  searchWords,
  textWords,
  tooShortToSearch,
  type DirectorySearchKind,
  type PlaceShape,
} from "../lib/directory-search.js";
import { MEMBERSHIP_BODIES, REGISTERS } from "../lib/member-options.js";
import { languagesOf, textOf, type DirectoryEntry } from "./directory.js";
import { isPlaceWords, lookupPlace, lookupPostcode } from "./directory-places.js";

/**
 * WHAT A TYPED SEARCH IS TAKEN TO MEAN (docs/find-a-therapist-spec.md, 1.2),
 * and everything the page needs to say so: the count line's kind and label,
 * the text or name that filters, the place that decides the area, and the
 * links beside the line. The order is lib/directory-search.ts's
 * `chooseReading`; the place lookups are services/directory-places.ts.
 */
export type SearchReading = {
  kind: DirectorySearchKind;
  /** What the count line names. */
  label: string;
  /** Words every result must match as text (1.3). */
  textQ?: string;
  /** A name search: only the people it names. */
  nameQ?: string;
  /** The area: a place or postcode's centre, and its boundary when it has one. */
  place?: { centre: { lat: number; lng: number }; shape?: PlaceShape | null; boundary?: "settlement" | "region" };
  /** The dark search pin, named as the line names it. */
  pin?: { lat: number; lng: number; label: string };
  /** A place plus topic words: the words, as typed. */
  topic?: string;
  /** "Other places called Denton": the word as typed, and each place. */
  others?: { called: string; places: { label: string; key: string }[] };
  /** "1 therapist named Hayes": the word, and how many. */
  named?: { word: string; count: number };
  didYouMean?: string;
  /** A UK postcode as it is written, for the box ("EC1A 1BB"). */
  postcode?: string;
  /** The page lists nobody (an unknown postcode). */
  noList?: boolean;
};

const namedCount = (pop: readonly DirectoryEntry[], words: string[]) => pop.filter((m) => personNamed(m, words)).length;
const textCount = (pop: readonly DirectoryEntry[], q: string) => pop.filter((m) => matchesListing(textOf(m), q)).length;

/** The query's own tokens, as typed, less those that named the place. */
function typedWithout(q: string, placeWords: string[]): string {
  const drop = new Set(placeWords);
  return q
    .trim()
    .split(/\s+/)
    .filter((t) => {
      const w = textWords(t);
      return w.length === 0 || !w.every((x) => drop.has(x));
    })
    .join(" ");
}

/** The tokens as typed that named the place ("Kingston" for Kingston upon Thames). */
function typedOnly(q: string, placeWords: string[]): string {
  const keep = new Set(placeWords);
  return q
    .trim()
    .split(/\s+/)
    .filter((t) => {
      const w = textWords(t);
      return w.length > 0 && w.every((x) => keep.has(x));
    })
    .join(" ");
}

/** What "Did you mean" may offer (1.6): listed names, and topic words. */
function nearMissCandidates(pop: readonly DirectoryEntry[]): string[] {
  const out = new Set<string>();
  for (const m of pop) {
    if (m.name) out.add(m.name);
    if (m.first && m.last) out.add(`${m.first} ${m.last}`);
    if (m.first) out.add(m.first);
    if (m.last) out.add(m.last);
    for (const l of languagesOf(m.languages)) out.add(l);
  }
  for (const line of DIRECTORY_WORD_LIST) for (const w of line) out.add(w);
  for (const a of [...AREAS_OF_EXPERIENCE_OPTIONS, ...ALSO_TRAINED_IN_OPTIONS, ...SPECIALIST_TRAINING_OPTIONS]) out.add(a);
  for (const b of [...REGISTERS, ...MEMBERSHIP_BODIES]) for (const n of [b.label, b.short]) out.add(n);
  return [...out];
}

/**
 * Read a typed search (1.2). `choosePlace` is a choice from "Other places
 * called …", `named` the "N therapists named X" link: the name, not the place.
 */
export async function readSearch(
  rawQ: string,
  pop: readonly DirectoryEntry[],
  opts: { ip: string; staff?: boolean; choosePlace?: string | null; named?: boolean },
): Promise<SearchReading> {
  const q = rawQ.trim();
  if (!q) return { kind: "none", label: "" };
  if (tooShortToSearch(q)) return { kind: "tooShort", label: q };

  const pc = postcodeInQuery(q);
  if (pc) {
    const found = await lookupPostcode(pc.postcode);
    if (found.status === "unknown") return { kind: "postcodeUnknown", label: pc.postcode, postcode: pc.postcode, noList: true };
    if (found.status === "down") return { kind: "postcodeDown", label: pc.postcode, postcode: pc.postcode };
    // Other place words are dropped ("London N5"); other words filter as text ("grief N5").
    const rest = pc.rest.length > 0 && !(await isPlaceWords(pc.rest)) ? pc.rest.join(" ") : "";
    return {
      kind: "point",
      label: pc.postcode,
      postcode: pc.postcode,
      place: { centre: found.centre },
      pin: { ...found.centre, label: pc.postcode },
      ...(rest ? { textQ: rest, topic: rest } : {}),
    };
  }

  const words = searchWords(q);
  if (opts.named) return { kind: "name", label: q, nameQ: q };
  const fullName = words.length >= 2 && pop.some((m) => personNamed(m, words));
  if (fullName) return { kind: "name", label: q, nameQ: q };

  const lookup = await lookupPlace(q, { ip: opts.ip, staff: opts.staff, choose: opts.choosePlace });
  if (lookup.status === "down") return { kind: "placeDown", label: q, textQ: q };

  const singleName = words.length === 1 && pop.some((m) => personNamed(m, words));
  const rest = lookup.status === "found" ? lookup.rest : [];
  const reading = chooseReading({
    postcode: false,
    fullName: false,
    place: lookup.status === "found" ? (isMinorPlace(lookup.chosen) ? "minor" : "major") : null,
    placeIsWholeQuery: rest.length === 0,
    otherWordsMatchSomeone: rest.length > 0 && textCount(pop, rest.join(" ")) > 0,
    singleName,
    textMatches: textCount(pop, q) > 0,
  });

  if ((reading === "place" || reading === "placeAndTopic" || reading === "minorPlace") && lookup.status === "found") {
    const p = lookup.chosen;
    const topic = reading === "placeAndTopic" ? typedWithout(q, lookup.placeWords) : undefined;
    const others = lookup.others.length > 0 ? { called: typedOnly(q, lookup.placeWords) || q, places: lookup.others.map((o) => ({ label: o.lineName, key: o.key })) } : undefined;
    const nameWord = words.length === 1 && singleName ? { word: q, count: namedCount(pop, words) } : undefined;
    const boundary = boundaryOf(p);
    return {
      kind: "place",
      label: lookup.lineName,
      place: { centre: p.centre, shape: p.shape ?? null, ...(boundary ? { boundary } : {}) },
      pin: { ...p.centre, label: lookup.lineName },
      ...(topic ? { topic, textQ: topic } : {}),
      ...(others ? { others } : {}),
      ...(nameWord ? { named: nameWord } : {}),
    };
  }
  if (reading === "name") return { kind: "name", label: q, nameQ: q };
  if (reading === "text") return { kind: "text", label: q, textQ: q };
  const near = didYouMean(q, nearMissCandidates(pop));
  return { kind: "text", label: q, textQ: q, ...(near && fold(near) !== fold(q) ? { didYouMean: near } : {}) };
}

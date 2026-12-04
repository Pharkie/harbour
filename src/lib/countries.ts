// Country of residence — shared, client-safe vocabulary (no DB/env imports) so the
// public directory, the self-service profile form, and the services all classify
// identically. This is the member's RESIDENCE, distinct from membership *type*
// (UK/International), which is the billing tier — see docs/specification.md.
//
// The legacy WordPress export stored the country as the tail of a free-text
// location, often as an ISO 3166-1 alpha-2 CODE ("Athens, GR", bare "SG"). So the
// normaliser below resolves codes AND common aliases to a canonical English name;
// canonicalise wherever a stored country is read so the facet shows real names.

// ISO 3166-1 alpha-2 → canonical English name. The single source for the picker
// list and for resolving codes found in stored data. (Crown Dependencies kept
// distinct from the UK, which is fine for a residence field.)
const ISO: Record<string, string> = {
  GB: "United Kingdom", IE: "Ireland", US: "United States", CA: "Canada",
  AU: "Australia", NZ: "New Zealand", ZA: "South Africa",
  AT: "Austria", BE: "Belgium", BG: "Bulgaria", HR: "Croatia", CY: "Cyprus",
  CZ: "Czechia", DK: "Denmark", EE: "Estonia", FI: "Finland", FR: "France",
  DE: "Germany", GR: "Greece", HU: "Hungary", IS: "Iceland", IT: "Italy",
  LV: "Latvia", LT: "Lithuania", LU: "Luxembourg", MT: "Malta", NL: "Netherlands",
  NO: "Norway", PL: "Poland", PT: "Portugal", RO: "Romania", SK: "Slovakia",
  SI: "Slovenia", ES: "Spain", SE: "Sweden", CH: "Switzerland", TR: "Turkey",
  GG: "Guernsey", JE: "Jersey", IM: "Isle of Man",
  RU: "Russia", UA: "Ukraine", RS: "Serbia", AL: "Albania", MK: "North Macedonia",
  IL: "Israel", AE: "United Arab Emirates", SA: "Saudi Arabia", QA: "Qatar",
  IN: "India", PK: "Pakistan", CN: "China", HK: "Hong Kong", TW: "Taiwan",
  JP: "Japan", KR: "South Korea", SG: "Singapore", MY: "Malaysia", TH: "Thailand",
  ID: "Indonesia", PH: "Philippines", VN: "Vietnam",
  MX: "Mexico", BR: "Brazil", AR: "Argentina", CL: "Chile", CO: "Colombia",
  PE: "Peru", UY: "Uruguay",
  EG: "Egypt", MA: "Morocco", NG: "Nigeria", KE: "Kenya", GH: "Ghana",
  // Remaining alpha-2 codes seen in (or plausible for) the register, so a coded
  // tail from the legacy export always resolves to a real name.
  MU: "Mauritius", LB: "Lebanon", BM: "Bermuda", GE: "Georgia", JO: "Jordan",
  LK: "Sri Lanka", BD: "Bangladesh", NP: "Nepal", IR: "Iran", IQ: "Iraq",
  KW: "Kuwait", BH: "Bahrain", OM: "Oman",
  LI: "Liechtenstein", MC: "Monaco", AD: "Andorra", SM: "San Marino",
  BA: "Bosnia and Herzegovina", ME: "Montenegro", XK: "Kosovo", MD: "Moldova",
  BY: "Belarus", AM: "Armenia", AZ: "Azerbaijan", KZ: "Kazakhstan",
  GI: "Gibraltar", FO: "Faroe Islands", GL: "Greenland",
  CR: "Costa Rica", PA: "Panama", EC: "Ecuador", VE: "Venezuela",
  DO: "Dominican Republic", JM: "Jamaica", TT: "Trinidad and Tobago",
  TN: "Tunisia", DZ: "Algeria", ET: "Ethiopia", TZ: "Tanzania",
  UG: "Uganda", ZW: "Zimbabwe", ZM: "Zambia", BW: "Botswana", NA: "Namibia",
};

// Aliases beyond the alpha-2 code (full-name variants, common shorthands) →
// canonical name. Lower-cased keys; matched case-insensitively.
const ALIASES: Record<string, string> = {
  "uk": "United Kingdom", "u.k.": "United Kingdom", "gb": "United Kingdom",
  "great britain": "United Kingdom", "britain": "United Kingdom",
  "england": "United Kingdom", "scotland": "United Kingdom",
  "wales": "United Kingdom", "northern ireland": "United Kingdom",
  "usa": "United States", "u.s.a.": "United States", "u.s.": "United States",
  "america": "United States", "united states of america": "United States",
  "uae": "United Arab Emirates",
  "republic of ireland": "Ireland", "eire": "Ireland",
  "holland": "Netherlands", "the netherlands": "Netherlands",
  // Specific values seen in the legacy export that aren't a code or a country
  // name: a bare city resolved to its country, common informal forms.
  "las vegas": "United States",
};

export const UK_CANONICAL = "United Kingdom";

// Recognised residences that aren't ISO-3166 countries — Crown Dependencies and
// territories members legitimately list. They join the picker + the name lookup
// so they're intentional options, not stray raw values in the facet.
const EXTRA_PLACES = ["Channel Islands"];

const CANONICAL_NAMES = [...Object.values(ISO), ...EXTRA_PLACES];

// Canonical names, lower-cased → canonical, so an already-spelled-out place
// (any case) maps to itself.
const NAME_BY_LOWER = new Map(CANONICAL_NAMES.map((n) => [n.toLowerCase(), n]));

/** Normalise a free-text / coded country to a canonical name: aliases and ISO
 *  alpha-2 codes resolve (UK / GR / USA → United Kingdom / Greece / United
 *  States); a spelled-out place maps to itself; anything still unrecognised is
 *  kept trimmed as-is so nothing is silently dropped. */
export function canonicalCountry(input: string | null | undefined): string {
  const v = (input ?? "").trim();
  if (!v) return "";
  const lower = v.toLowerCase();
  if (ALIASES[lower]) return ALIASES[lower];
  if (/^[a-z]{2}$/i.test(v) && ISO[v.toUpperCase()]) return ISO[v.toUpperCase()]!;
  return NAME_BY_LOWER.get(lower) ?? v;
}

/** How long `members.country` is allowed to be. The column is unbounded `text`;
 *  this is a guard against a paste, not a schema fact, and it lives here so both
 *  writers use the same number. */
export const COUNTRY_MAX = 100;

/**
 * A country of residence AS IT IS STORED — canonical, capped, or null.
 *
 * 🛑 THE ONE PLACE, for a member editing their own profile and for the office
 * editing them in People alike. The Country facet, the map's country grouping
 * and the Members-by-country report all group on this string, so two writers
 * that stored it differently ("UK" as typed, "United Kingdom" canonical) would
 * file one person under two headings depending on who had last touched the
 * record, and nothing anywhere would say so.
 *
 * Canonicalising at the write and not at the read is deliberate: the facet
 * counts a column, the CSV export ships it, and a normalisation applied only on
 * the way out is one a query cannot see.
 */
export const storedCountry = (input: string | null | undefined): string | null => canonicalCountry(input).slice(0, COUNTRY_MAX) || null;

/**
 * A canonical name from an ISO 3166-1 alpha-2 code, or "" when the code is not
 * one this file knows. Case-insensitive: Nominatim sends `country_code` in
 * lower case ("gb", "ie" — read off tests/fixtures/geocode/nominatim-addr-*.json).
 *
 * This is how a geocoder's answer becomes a country of residence: the code is
 * the one thing in a Nominatim reply that does not depend on the language it
 * answered in, so "Ελλάς", "Greece" and "Grèce" all arrive as `gr`.
 */
export function countryFromCode(code: string | null | undefined): string {
  const c = (code ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? (ISO[c] ?? "") : "";
}

/** True when a (canonicalised) country is the UK. Not used by the public facet
 *  (that's dynamic), but handy for any UK/rest-of-world split off residence. */
export const isUKCountry = (input: string | null | undefined): boolean =>
  canonicalCountry(input) === UK_CANONICAL;

// The picker list: United Kingdom + Ireland lead (the bulk of the register), then
// every other country A→Z. Derived from the ISO map so codes and picker stay in
// step (no second list to drift).
export const COUNTRIES: string[] = (() => {
  const lead = ["United Kingdom", "Ireland"];
  const rest = CANONICAL_NAMES
    .filter((n) => !lead.includes(n))
    .sort((a, b) => a.localeCompare(b));
  return [...lead, ...rest];
})();

// Canonical name → ISO 3166-1 alpha-2, the reverse of ISO above. Derived from
// the same map so a country cannot have a code here and a different one there.
const CODE_BY_NAME = new Map(Object.entries(ISO).map(([code, name]) => [name.toLowerCase(), code]));

/**
 * A country's ISO 3166-1 alpha-2 code, or "" when there isn't one.
 *
 * For the portable export (docs/data-export.md): White Fuse and MemberPress
 * both require `GB` rather than "United Kingdom", so the export ships the name
 * AND the code side by side and lets the target pick. Input is canonicalised
 * first, so "UK", "britain" and "United Kingdom" all give "GB".
 *
 * Returns "" for EXTRA_PLACES like "Channel Islands", which are legitimate
 * residences but not ISO countries — a blank cell is honest, and inventing a
 * code would put members in the wrong country.
 */
export function countryCode(input: string | null | undefined): string {
  const canon = canonicalCountry(input);
  return canon ? (CODE_BY_NAME.get(canon.toLowerCase()) ?? "") : "";
}

// Canonical name → its alias search terms (reverse of ALIASES), so the combobox
// can match "england"/"britain" → United Kingdom and "america" → United States.
const ALIAS_TERMS: Record<string, string[]> = (() => {
  const m: Record<string, string[]> = {};
  for (const [alias, canon] of Object.entries(ALIASES)) (m[canon] ??= []).push(alias);
  return m;
})();

/**
 * Type-ahead search over the country list, matching the canonical name AND its
 * aliases (so "brit"/"england" → United Kingdom, "amer" → United States). Prefix
 * matches rank above substring matches, then alphabetical. Empty query returns
 * the leading slice. Pure + client-safe — drives the profile combobox.
 */
export function searchCountries(query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return COUNTRIES.slice(0, limit);
  const scored: { name: string; score: number }[] = [];
  for (const name of COUNTRIES) {
    const terms = [name, ...(ALIAS_TERMS[name] ?? [])].map((t) => t.toLowerCase());
    let score = -1;
    for (const t of terms) {
      if (t.startsWith(q)) score = Math.max(score, 2);
      else if (t.includes(q)) score = Math.max(score, 1);
    }
    if (score >= 0) scored.push({ name, score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
}

/**
 * THE AREAS FIND A THERAPIST KNOWS BY NAME WITHOUT ASKING (docs/find-a-therapist-spec.md, 2.4).
 *
 * postcodes.io's UK place list holds towns, villages and the like, but no
 * council area, county, nation or country. These are the rest: Greater London,
 * the 33 London boroughs, the counties (ceremonial and traditional, Welsh
 * principal areas, Scottish council areas, Northern Ireland's six), the four
 * nations and the world's countries. A word on this list is a place of that
 * kind, so the search asks the geocoder once, in the right scope, and stores the
 * answer as pinned: never evicted (services/directory-places.ts).
 *
 * Names as a visitor types them, lower case; matching folds accents.
 */

export type KnownAreaKind = "city" | "council" | "county" | "nation" | "country";

const LONDON = ["london", "greater london"];

/** The 32 London boroughs and the City. */
export const LONDON_BOROUGHS = [
  "barking and dagenham", "barnet", "bexley", "brent", "bromley", "camden", "city of london", "croydon", "ealing", "enfield",
  "greenwich", "hackney", "hammersmith and fulham", "haringey", "harrow", "havering", "hillingdon", "hounslow", "islington",
  "kensington and chelsea", "kingston upon thames", "lambeth", "lewisham", "merton", "newham", "redbridge",
  "richmond upon thames", "southwark", "sutton", "tower hamlets", "waltham forest", "wandsworth", "westminster",
];

const ENGLAND_COUNTIES = [
  // Ceremonial.
  "bedfordshire", "berkshire", "buckinghamshire", "cambridgeshire", "cheshire", "cornwall", "cumbria", "derbyshire", "devon",
  "dorset", "county durham", "east riding of yorkshire", "east sussex", "essex", "gloucestershire", "greater manchester",
  "hampshire", "herefordshire", "hertfordshire", "isle of wight", "kent", "lancashire", "leicestershire", "lincolnshire",
  "merseyside", "norfolk", "north yorkshire", "northamptonshire", "northumberland", "nottinghamshire", "oxfordshire", "rutland",
  "shropshire", "somerset", "south yorkshire", "staffordshire", "suffolk", "surrey", "tyne and wear", "warwickshire",
  "west midlands", "west sussex", "west yorkshire", "wiltshire", "worcestershire",
  // Traditional.
  "middlesex", "yorkshire", "cumberland", "westmorland", "huntingdonshire", "sussex",
];

const WALES_COUNTIES = [
  "anglesey", "isle of anglesey", "gwynedd", "conwy", "denbighshire", "flintshire", "wrexham", "ceredigion", "powys",
  "pembrokeshire", "carmarthenshire", "monmouthshire", "glamorgan", "vale of glamorgan", "rhondda cynon taf",
];

const SCOTLAND_COUNTIES = [
  "aberdeenshire", "argyll and bute", "dumfries and galloway", "east lothian", "west lothian", "midlothian", "fife",
  "highland", "moray", "perth and kinross", "scottish borders", "south lanarkshire", "north lanarkshire", "east ayrshire",
  "north ayrshire", "south ayrshire", "orkney", "orkney islands", "shetland", "shetland islands", "na h-eileanan siar",
  "outer hebrides",
];

const NORTHERN_IRELAND_COUNTIES = [
  "county antrim", "county armagh", "county down", "county fermanagh", "county londonderry", "county tyrone",
];

const COUNTIES = [...ENGLAND_COUNTIES, ...WALES_COUNTIES, ...SCOTLAND_COUNTIES, ...NORTHERN_IRELAND_COUNTIES];

export const NATIONS = ["england", "scotland", "wales", "northern ireland"];

/** England's regions other than London and the West Midlands, whose name is the
 *  ceremonial county's already. Each is a boundary the geocoder holds, read as a
 *  county-sized area (a place page lists who is inside it). */
export const ENGLISH_REGIONS = [
  "north east england", "north west england", "yorkshire and the humber", "east midlands", "east of england", "south east england",
  "south west england",
];

export const COUNTRIES = [
  "afghanistan", "albania", "algeria", "andorra", "angola", "argentina", "armenia", "australia", "austria", "azerbaijan",
  "bahamas", "bahrain", "bangladesh", "barbados", "belarus", "belgium", "belize", "benin", "bhutan", "bolivia",
  "bosnia and herzegovina", "botswana", "brazil", "brunei", "bulgaria", "burkina faso", "burundi", "cambodia", "cameroon",
  "canada", "cape verde", "central african republic", "chad", "chile", "china", "colombia", "comoros", "costa rica", "croatia",
  "cuba", "cyprus", "czechia", "czech republic", "denmark", "djibouti", "dominica", "dominican republic", "ecuador", "egypt",
  "el salvador", "equatorial guinea", "eritrea", "estonia", "eswatini", "ethiopia", "fiji", "finland", "france", "gabon",
  "gambia", "georgia", "germany", "ghana", "greece", "grenada", "guatemala", "guinea", "guinea-bissau", "guyana", "haiti",
  "honduras", "hungary", "iceland", "india", "indonesia", "iran", "iraq", "ireland", "israel", "italy", "ivory coast",
  "jamaica", "japan", "jordan", "kazakhstan", "kenya", "kiribati", "kosovo", "kuwait", "kyrgyzstan", "laos", "latvia",
  "lebanon", "lesotho", "liberia", "libya", "liechtenstein", "lithuania", "luxembourg", "madagascar", "malawi", "malaysia",
  "maldives", "mali", "malta", "mauritania", "mauritius", "mexico", "moldova", "monaco", "mongolia", "montenegro", "morocco",
  "mozambique", "myanmar", "namibia", "nepal", "netherlands", "new zealand", "nicaragua", "niger", "nigeria", "north korea",
  "north macedonia", "norway", "oman", "pakistan", "palestine", "panama", "papua new guinea", "paraguay", "peru",
  "philippines", "poland", "portugal", "qatar", "romania", "russia", "rwanda", "saint lucia", "samoa", "san marino",
  "saudi arabia", "senegal", "serbia", "seychelles", "sierra leone", "singapore", "slovakia", "slovenia", "somalia",
  "south africa", "south korea", "south sudan", "spain", "sri lanka", "sudan", "suriname", "sweden", "switzerland", "syria",
  "taiwan", "tajikistan", "tanzania", "thailand", "togo", "tonga", "trinidad and tobago", "tunisia", "turkey", "turkmenistan",
  "uganda", "ukraine", "united arab emirates", "united kingdom", "united states", "united states of america", "usa",
  "uruguay", "uzbekistan", "vanuatu", "vatican city", "venezuela", "vietnam", "yemen", "zambia", "zimbabwe",
];

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

const KNOWN = new Map<string, KnownAreaKind>([
  ...COUNTRIES.map((n) => [n, "country"] as const),
  ...NATIONS.map((n) => [n, "nation"] as const),
  ...COUNTIES.map((n) => [n, "county"] as const),
  ...ENGLISH_REGIONS.map((n) => [n, "county"] as const),
  ...LONDON_BOROUGHS.map((n) => [n, "council"] as const),
  ...LONDON.map((n) => [n, "city"] as const),
]);

/** A name as the search keys it (lib/directory-search.ts, searchWords): split
 *  on anything not a letter or digit, one-letter words dropped, so
 *  "guinea-bissau" is "guinea bissau" and "na h-eileanan siar" is "na eileanan siar". */
const searchKey = (s: string) =>
  fold(s)
    .replace(/['’‘`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1)
    .join(" ");

const KNOWN_BY_KEY = new Map([...KNOWN].map(([n, kind]) => [searchKey(n), kind]));

/** What kind of area these words name, when they name one on the list: by
 *  the name as typed or by the search's key for it. */
export function knownArea(words: string): KnownAreaKind | null {
  return KNOWN.get(fold(words)) ?? KNOWN_BY_KEY.get(searchKey(words)) ?? null;
}

const NATION_OF = new Map<string, string>([
  ...[...ENGLAND_COUNTIES, ...ENGLISH_REGIONS, ...LONDON, ...LONDON_BOROUGHS].map((n) => [n, "England"] as const),
  ...WALES_COUNTIES.map((n) => [n, "Wales"] as const),
  ...SCOTLAND_COUNTIES.map((n) => [n, "Scotland"] as const),
  ...NORTHERN_IRELAND_COUNTIES.map((n) => [n, "Northern Ireland"] as const),
  ["england", "England"],
  ["wales", "Wales"],
  ["scotland", "Scotland"],
  ["northern ireland", "Northern Ireland"],
]);

/** The UK nation a county, borough or nation on the list is in ("Isle of
 *  Wight" → England), or null when it is not on the list. */
export function nationOf(area: string): string | null {
  return NATION_OF.get(fold(area).replace(/^(london borough of|royal borough of)\s+/, "")) ?? null;
}

/** Is this a London borough's name ("Kensington and Chelsea", "London Borough of Hillingdon")? */
export function isLondonBorough(name: string): boolean {
  const n = fold(name).replace(/^(london borough of|royal borough of|the royal borough of|city of westminster)\s*/, "");
  return LONDON_BOROUGHS.includes(n) || fold(name) === "city of westminster";
}

/** Every area on the list, lower case as typed, with its kind: the warm-up
 *  script's work list and the suggestions' (scripts/dev/directory-places-warm.ts). */
export function knownAreas(): [string, KnownAreaKind][] {
  return [...KNOWN.entries()];
}

const SMALL_WORDS = new Set(["and", "of", "upon", "on", "the", "na"]);

/** A listed name as a place name is written: "Richmond upon Thames", "Isle of Wight". */
export function knownAreaTitle(words: string): string {
  if (fold(words) === "usa") return "USA";
  return fold(words)
    .split(" ")
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.replace(/(^|-)(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase())))
    .join(" ");
}

/**
 * THE PLACES FIND A THERAPIST'S E2E SUITE MAY KNOW, AND NOTHING ELSE.
 *
 * One module, the one truth (docs/find-a-therapist-spec.md, section 10): every
 * answer the suite's fake geocoder and fake postcodes.io give
 * (`tests/e2e/_fat-geo.ts`) is read from here, UK and world alike. Each place
 * carries what the spec's ranking and line need: its kind, population, county
 * (or district), country, local and English name, centre, and its boundary
 * shape, or none.
 *
 * 🛑 THE SHAPES ARE COARSE, ON PURPOSE. A handful of vertices each, drawn to be
 * right to within a few miles; the synthetic register (`_fat-register.ts`)
 * puts every member it adds well clear of an edge, and the seeded register's
 * cities sit deep inside theirs. What the suite pins is the RULE ("inside" is
 * the published pin in the shape, never the bounding rectangle), so London's
 * shape is deliberately not its rectangle: Woking sits inside Greater London's
 * box and outside its shape.
 *
 * Coordinates in a shape are GeoJSON order, [lng, lat]. `centre` is {lat, lng}.
 */

export type PlaceKind =
  | "country"
  | "nation"
  | "county"
  | "capital"
  | "city"
  | "council"
  | "town"
  | "suburb"
  | "village"
  | "hamlet"
  | "island"
  | "locality";

export type Shape =
  | { type: "Polygon"; coordinates: [number, number][][] }
  | { type: "MultiPolygon"; coordinates: [number, number][][][] };

export type FatPlace = {
  /** Stable id within this module. */
  id: string;
  /** The place's own name, as the geocoder gives it ("Lisboa", "Greater London"). */
  name: string;
  /** Its English name, the one the page uses ("Lisbon", "London"). */
  english: string;
  kind: PlaceKind;
  /** Inside the United Kingdom. */
  uk: boolean;
  country: string;
  countryCode: string;
  /** County, or the London borough / district for a suburb ("Hillingdon"). */
  county?: string;
  population?: number;
  centre: { lat: number; lng: number };
  /** The boundary, or none (a place with no boundary is searched by distance alone). */
  shape?: Shape;
  /** The geocoder's own importance, which orders its answers. */
  importance: number;
};

import REAL from "./_fat-real-places.json";

const poly = (...ring: [number, number][]): Shape => ({ type: "Polygon", coordinates: [[...ring, ring[0]!]] });

// ── United Kingdom ───────────────────────────────────────────────────────────

const UK = (p: Omit<FatPlace, "uk" | "country" | "countryCode" | "importance"> & { importance?: number }): FatPlace => ({
  uk: true,
  country: "United Kingdom",
  countryCode: "gb",
  importance: 0.5,
  ...p,
});

export const GREATER_LONDON = UK({
  id: "greater-london",
  name: "Greater London",
  english: "London",
  kind: "city",
  county: "Greater London",
  population: 8_945_000,
  centre: { lat: 51.5074456, lng: -0.1277653 },
  // An octagon, not the rectangle Nominatim's box draws (51.2868 to 51.6919 N,
  // 0.5104 W to 0.3340 E): its corners are Surrey, Kent, Essex and Hertfordshire.
  shape: poly([-0.1, 51.69], [0.2, 51.63], [0.33, 51.52], [0.15, 51.37], [-0.1, 51.29], [-0.4, 51.35], [-0.51, 51.5], [-0.4, 51.64]),
  importance: 0.89,
});

export const CAMDEN = UK({
  id: "camden",
  name: "London Borough of Camden",
  english: "Camden",
  kind: "council",
  county: "Greater London",
  population: 210_000,
  centre: { lat: 51.5423, lng: -0.1527 },
  shape: poly([-0.214, 51.57], [-0.11, 51.57], [-0.106, 51.512], [-0.15, 51.515], [-0.214, 51.545]),
});

export const HACKNEY = UK({
  id: "hackney",
  name: "London Borough of Hackney",
  english: "Hackney",
  kind: "council",
  county: "Greater London",
  population: 259_000,
  centre: { lat: 51.5455, lng: -0.0553 },
  shape: poly([-0.105, 51.578], [-0.02, 51.578], [-0.02, 51.522], [-0.105, 51.522]),
});

export const KINGSTON_UPON_THAMES = UK({
  id: "kingston-upon-thames",
  name: "Royal Borough of Kingston upon Thames",
  english: "Kingston upon Thames",
  kind: "council",
  county: "Greater London",
  population: 168_000,
  centre: { lat: 51.3926, lng: -0.2939 },
  shape: poly([-0.33, 51.425], [-0.245, 51.425], [-0.245, 51.33], [-0.33, 51.33]),
});

export const RICHMOND_UPON_THAMES = UK({
  id: "richmond-upon-thames",
  name: "London Borough of Richmond upon Thames",
  english: "Richmond upon Thames",
  kind: "council",
  county: "Greater London",
  population: 195_000,
  centre: { lat: 51.4479, lng: -0.3261 },
  shape: poly([-0.4, 51.48], [-0.25, 51.48], [-0.25, 51.428], [-0.4, 51.428]),
});

export const WATFORD_BOROUGH = UK({
  id: "watford-borough",
  name: "Watford",
  english: "Watford",
  kind: "council",
  county: "Hertfordshire",
  population: 102_000,
  centre: { lat: 51.6565, lng: -0.3903 },
  shape: poly([-0.44, 51.69], [-0.36, 51.69], [-0.36, 51.63], [-0.44, 51.63]),
});

/** The town of the same name, inside the borough: one answer, the borough's shape. */
export const WATFORD_TOWN = UK({
  id: "watford-town",
  name: "Watford",
  english: "Watford",
  kind: "town",
  county: "Hertfordshire",
  population: 90_000,
  centre: { lat: 51.6553, lng: -0.3963 },
});

export const SWINDON_BOROUGH = UK({
  id: "swindon-borough",
  name: "Swindon",
  english: "Swindon",
  kind: "council",
  county: "Wiltshire",
  population: 233_000,
  centre: { lat: 51.5813, lng: -1.7505 },
  shape: poly([-1.88, 51.66], [-1.62, 51.66], [-1.62, 51.5], [-1.88, 51.5]),
});

export const SWINDON_TOWN = UK({
  id: "swindon-town",
  name: "Swindon",
  english: "Swindon",
  kind: "town",
  county: "Wiltshire",
  population: 183_000,
  centre: { lat: 51.5584, lng: -1.7812 },
});

export const MIDDLESEX = UK({
  id: "middlesex",
  name: "Middlesex",
  english: "Middlesex",
  kind: "county",
  population: 2_300_000,
  centre: { lat: 51.55, lng: -0.3 },
  shape: poly([-0.52, 51.7], [-0.08, 51.7], [-0.08, 51.51], [-0.2, 51.47], [-0.52, 51.4]),
});

export const KENT = UK({
  id: "kent",
  name: "Kent",
  english: "Kent",
  kind: "county",
  population: 1_846_000,
  centre: { lat: 51.19, lng: 0.73 },
  shape: poly([0.05, 51.48], [0.7, 51.48], [1.45, 51.39], [1.41, 51.1], [0.9, 50.91], [0.05, 51.1]),
});

export const ESSEX = UK({
  id: "essex",
  name: "Essex",
  english: "Essex",
  kind: "county",
  population: 1_877_000,
  centre: { lat: 51.77, lng: 0.59 },
  shape: poly([0.05, 52.09], [0.75, 52.09], [1.3, 51.95], [0.95, 51.5], [0.05, 51.5]),
});

export const YORKSHIRE = UK({
  id: "yorkshire",
  name: "Yorkshire",
  english: "Yorkshire",
  kind: "county",
  population: 5_480_000,
  centre: { lat: 54.0, lng: -1.5 },
  shape: poly([-2.6, 54.65], [-0.1, 54.65], [-0.1, 53.6], [-1.3, 53.3], [-2.2, 53.3], [-2.6, 53.8]),
});

export const WALES = UK({
  id: "wales",
  name: "Cymru / Wales",
  english: "Wales",
  kind: "nation",
  population: 3_131_000,
  centre: { lat: 52.29, lng: -3.74 },
  shape: poly([-5.3, 51.6], [-3.9, 51.35], [-2.7, 51.5], [-2.65, 52.8], [-3.0, 53.45], [-4.7, 53.45], [-5.0, 52.6]),
});

export const SCOTLAND = UK({
  id: "scotland",
  name: "Alba / Scotland",
  english: "Scotland",
  kind: "nation",
  population: 5_436_000,
  centre: { lat: 56.79, lng: -4.18 },
  shape: poly([-7.6, 54.63], [-5.2, 54.63], [-3.05, 54.95], [-2.03, 55.81], [-1.5, 56.2], [-0.75, 60.86], [-7.6, 58.7]),
});

export const NORTHERN_IRELAND = UK({
  id: "northern-ireland",
  name: "Northern Ireland",
  english: "Northern Ireland",
  kind: "nation",
  population: 1_903_000,
  centre: { lat: 54.65, lng: -6.7 },
  shape: poly([-8.18, 54.45], [-7.25, 55.31], [-6.0, 55.25], [-5.43, 54.5], [-6.27, 54.02], [-7.6, 54.1]),
});

export const ISLE_OF_LEWIS = UK({
  id: "isle-of-lewis",
  name: "Lewis",
  english: "the Isle of Lewis",
  kind: "island",
  county: "Na h-Eileanan Siar",
  population: 18_500,
  centre: { lat: 58.2, lng: -6.6 },
  shape: poly([-7.1, 58.52], [-6.15, 58.52], [-6.15, 57.85], [-7.1, 57.85]),
});

export const CAMBRIDGE = UK({
  id: "cambridge",
  name: "Cambridge",
  english: "Cambridge",
  kind: "city",
  county: "Cambridgeshire",
  population: 145_700,
  centre: { lat: 52.2053, lng: 0.1218 },
  shape: poly([0.07, 52.24], [0.19, 52.24], [0.19, 52.16], [0.07, 52.16]),
});

export const MANCHESTER = UK({
  id: "manchester",
  name: "Manchester",
  english: "Manchester",
  kind: "city",
  county: "Greater Manchester",
  population: 552_000,
  centre: { lat: 53.4794, lng: -2.2453 },
  shape: poly([-2.32, 53.55], [-2.15, 53.55], [-2.15, 53.4], [-2.32, 53.4]),
});

export const LEEDS = UK({
  id: "leeds",
  name: "Leeds",
  english: "Leeds",
  kind: "city",
  county: "West Yorkshire",
  population: 812_000,
  centre: { lat: 53.8008, lng: -1.5491 },
  shape: poly([-1.8, 53.95], [-1.29, 53.95], [-1.29, 53.7], [-1.8, 53.7]),
});

export const BRIGHTON = UK({ id: "brighton", name: "Brighton", english: "Brighton", kind: "town", county: "East Sussex", population: 229_700, centre: { lat: 50.8225, lng: -0.1372 } });
export const HIGHBURY = UK({ id: "highbury", name: "Highbury", english: "Highbury", kind: "suburb", county: "Islington", population: 26_000, centre: { lat: 51.552, lng: -0.097 } });
export const HAMMERSMITH = UK({ id: "hammersmith", name: "Hammersmith", english: "Hammersmith", kind: "suburb", county: "Hammersmith and Fulham", population: 80_000, centre: { lat: 51.4920377, lng: -0.2236401 } });
export const CHELSEA_LONDON = UK({ id: "chelsea-london", name: "Chelsea", english: "Chelsea", kind: "suburb", county: "Kensington and Chelsea", population: 39_000, centre: { lat: 51.4875, lng: -0.1687 } });
export const HAYES_HILLINGDON = UK({ id: "hayes-hillingdon", name: "Hayes", english: "Hayes", kind: "suburb", county: "Hillingdon", population: 83_500, centre: { lat: 51.513, lng: -0.421 } });
export const HAYES_BROMLEY = UK({ id: "hayes-bromley", name: "Hayes", english: "Hayes", kind: "suburb", county: "Bromley", population: 15_000, centre: { lat: 51.376, lng: 0.012 } });
export const DENTON_GM = UK({ id: "denton-gm", name: "Denton", english: "Denton", kind: "town", county: "Greater Manchester", population: 36_591, centre: { lat: 53.4554, lng: -2.1122 } });
export const DENTON_KENT = UK({ id: "denton-kent", name: "Denton", english: "Denton", kind: "village", county: "Kent", population: 500, centre: { lat: 51.18, lng: 1.17 } });
export const DENTON_NORFOLK = UK({ id: "denton-norfolk", name: "Denton", english: "Denton", kind: "village", county: "Norfolk", population: 300, centre: { lat: 52.44, lng: 1.35 } });
export const WASHINGTON_TW = UK({ id: "washington-tw", name: "Washington", english: "Washington", kind: "town", county: "Tyne and Wear", population: 67_000, centre: { lat: 54.9, lng: -1.52 } });
export const WASHINGTON_WS = UK({ id: "washington-ws", name: "Washington", english: "Washington", kind: "village", county: "West Sussex", population: 1_100, centre: { lat: 50.905, lng: -0.408 } });
export const WELLINGTON_SOMERSET = UK({ id: "wellington-somerset", name: "Wellington", english: "Wellington", kind: "town", county: "Somerset", population: 14_549, centre: { lat: 50.978, lng: -3.224 } });
/** Bigger, but a suburb of Telford: kind before population. */
export const WELLINGTON_TELFORD = UK({ id: "wellington-telford", name: "Wellington", english: "Wellington", kind: "suburb", county: "Telford and Wrekin", population: 25_554, centre: { lat: 52.7, lng: -2.517 } });
export const HAMILTON_SL = UK({ id: "hamilton-sl", name: "Hamilton", english: "Hamilton", kind: "town", county: "South Lanarkshire", population: 54_000, centre: { lat: 55.777, lng: -4.039 } });
export const NEWPORT_WALES = UK({ id: "newport-wales", name: "Newport", english: "Newport", kind: "city", county: "Wales", population: 130_000, centre: { lat: 51.588, lng: -2.998 } });
export const NEWPORT_IOW = UK({ id: "newport-iow", name: "Newport", english: "Newport", kind: "town", county: "Isle of Wight", population: 25_000, centre: { lat: 50.701, lng: -1.2883 } });
export const NEWPORT_SHROPSHIRE = UK({ id: "newport-shropshire", name: "Newport", english: "Newport", kind: "town", county: "Shropshire", population: 11_000, centre: { lat: 52.769, lng: -2.378 } });
export const PERTH_SCOTLAND = UK({ id: "perth-scotland", name: "Perth", english: "Perth", kind: "city", county: "Scotland", population: 47_000, centre: { lat: 56.396, lng: -3.437 } });
export const BOSTON_LINCS = UK({ id: "boston-lincs", name: "Boston", english: "Boston", kind: "town", county: "Lincolnshire", population: 45_000, centre: { lat: 52.978, lng: -0.026 } });
export const PRESTON_LANCS = UK({ id: "preston-lancs", name: "Preston", english: "Preston", kind: "city", county: "Lancashire", population: 141_000, centre: { lat: 53.763, lng: -2.703 } });
export const PRESTON_DORSET = UK({ id: "preston-dorset", name: "Preston", english: "Preston", kind: "village", county: "Dorset", population: 3_000, centre: { lat: 50.645, lng: -2.415 } });
export const SCARBOROUGH = UK({ id: "scarborough", name: "Scarborough", english: "Scarborough", kind: "town", county: "North Yorkshire", population: 61_000, centre: { lat: 54.28, lng: -0.4 } });
export const KINGSTON_DORSET = UK({ id: "kingston-dorset", name: "Kingston", english: "Kingston", kind: "village", county: "Dorset", population: 200, centre: { lat: 50.617, lng: -2.06 } });
export const KINGSTON_BAGPUIZE = UK({ id: "kingston-bagpuize", name: "Kingston Bagpuize", english: "Kingston Bagpuize", kind: "village", county: "Oxfordshire", population: 2_000, centre: { lat: 51.68, lng: -1.41 } });
export const RICHMOND_NYORKS = UK({ id: "richmond-nyorks", name: "Richmond", english: "Richmond", kind: "town", county: "North Yorkshire", population: 8_400, centre: { lat: 54.403, lng: -1.737 } });
/** A hamlet in Bedfordshire, which never beats Ireland the country. */
export const IRELAND_BEDS = UK({ id: "ireland-beds", name: "Ireland", english: "Ireland", kind: "hamlet", county: "Bedfordshire", population: 50, centre: { lat: 52.06, lng: -0.36 } });
/** A locality: "Knowles" stays a name. */
export const KNOWLES_LOCALITY = UK({ id: "knowles", name: "Knowles", english: "Knowles", kind: "locality", county: "Northumberland", centre: { lat: 55.0, lng: -1.6 } });
export const NEW_YORK_LINCS = UK({ id: "new-york-lincs", name: "New York", english: "New York", kind: "village", county: "Lincolnshire", population: 300, centre: { lat: 53.08, lng: -0.14 } });
export const SEXHOW = UK({ id: "sexhow", name: "Sexhow", english: "Sexhow", kind: "hamlet", county: "North Yorkshire", population: 20, centre: { lat: 54.45, lng: -1.25 } });
export const GRIMSBY = UK({ id: "grimsby", name: "Grimsby", english: "Grimsby", kind: "town", county: "Lincolnshire", population: 86_000, centre: { lat: 53.5675, lng: -0.08 } });
export const BIRMINGHAM = UK({ id: "birmingham", name: "Birmingham", english: "Birmingham", kind: "city", county: "West Midlands", population: 1_145_000, centre: { lat: 52.4797, lng: -1.9026 } });

// ── Abroad ───────────────────────────────────────────────────────────────────

const ABROAD = (p: Omit<FatPlace, "uk" | "importance"> & { importance?: number }): FatPlace => ({ uk: false, importance: 0.6, ...p });

export const IRELAND = ABROAD({
  id: "ireland",
  name: "Éire / Ireland",
  english: "Ireland",
  kind: "country",
  country: "Ireland",
  countryCode: "ie",
  population: 5_150_000,
  centre: { lat: 52.865, lng: -7.98 },
  shape: poly([-10.5, 51.4], [-6.0, 52.0], [-6.0, 54.0], [-7.6, 54.1], [-8.18, 54.45], [-7.25, 55.31], [-8.5, 55.4], [-10.5, 54.0]),
  importance: 0.9,
});

export const PARIS = ABROAD({
  id: "paris",
  name: "Paris",
  english: "Paris",
  kind: "capital",
  country: "France",
  countryCode: "fr",
  population: 2_103_000,
  centre: { lat: 48.8589, lng: 2.32 },
  // The city itself, which stops short of Vincennes (2.439 E).
  shape: poly([2.224, 48.902], [2.415, 48.902], [2.415, 48.815], [2.224, 48.815]),
  importance: 0.88,
});

export const LISBON = ABROAD({
  id: "lisbon",
  name: "Lisboa",
  english: "Lisbon",
  kind: "capital",
  country: "Portugal",
  countryCode: "pt",
  population: 545_000,
  centre: { lat: 38.7077507, lng: -9.1365919 },
  shape: poly([-9.23, 38.8], [-9.09, 38.8], [-9.09, 38.69], [-9.23, 38.69]),
  importance: 0.8,
});

export const NEW_YORK = ABROAD({
  id: "new-york",
  name: "New York",
  english: "New York",
  kind: "city",
  country: "United States",
  countryCode: "us",
  population: 8_336_000,
  centre: { lat: 40.7128, lng: -74.006 },
  shape: poly([-74.26, 40.92], [-73.7, 40.92], [-73.7, 40.49], [-74.26, 40.49]),
  importance: 0.85,
});

export const VILNIUS = ABROAD({
  id: "vilnius",
  name: "Vilnius",
  english: "Vilnius",
  kind: "capital",
  country: "Lithuania",
  countryCode: "lt",
  population: 590_000,
  centre: { lat: 54.6872, lng: 25.2797 },
  shape: poly([25.0, 54.8], [25.48, 54.8], [25.48, 54.6], [25.0, 54.6]),
});

export const UNITED_STATES = ABROAD({
  id: "united-states",
  name: "United States",
  english: "the United States",
  kind: "country",
  country: "United States",
  countryCode: "us",
  population: 334_000_000,
  centre: { lat: 39.78, lng: -100.45 },
  shape: poly([-124.8, 48.4], [-95.2, 49.0], [-82.5, 45.3], [-67.0, 47.4], [-70.0, 41.0], [-80.0, 25.0], [-97.4, 25.9], [-117.1, 32.5]),
  importance: 0.95,
});

/** Nobody listed inside it, and the four in Vilnius within 150 miles of its middle. */
export const BELARUS = ABROAD({
  id: "belarus",
  name: "Беларусь",
  english: "Belarus",
  kind: "country",
  country: "Belarus",
  countryCode: "by",
  population: 9_200_000,
  centre: { lat: 53.71, lng: 27.95 },
  shape: poly([28.2, 56.17], [26.6, 55.6], [25.8, 54.9], [25.6, 54.3], [23.5, 53.9], [23.2, 52.3], [24.5, 51.5], [30.6, 51.3], [31.8, 52.1], [32.7, 53.1], [31.0, 55.7]),
  importance: 0.85,
});

/** Nobody listed within 150 miles. */
export const REYKJAVIK = ABROAD({
  id: "reykjavik",
  name: "Reykjavík",
  english: "Reykjavik",
  kind: "capital",
  country: "Iceland",
  countryCode: "is",
  population: 140_000,
  centre: { lat: 64.1466, lng: -21.9426 },
  shape: poly([-22.05, 64.18], [-21.7, 64.18], [-21.7, 64.08], [-22.05, 64.08]),
});

export const BOSTON_MA = ABROAD({ id: "boston-ma", name: "Boston", english: "Boston", kind: "city", country: "United States", countryCode: "us", population: 650_000, centre: { lat: 42.3601, lng: -71.0589 }, importance: 0.8 });
export const PERTH_WA = ABROAD({ id: "perth-wa", name: "Perth", english: "Perth", kind: "city", country: "Australia", countryCode: "au", population: 2_100_000, centre: { lat: -31.9523, lng: 115.8613 }, importance: 0.8 });
export const KINGSTON_JAMAICA = ABROAD({ id: "kingston-jamaica", name: "Kingston", english: "Kingston", kind: "capital", country: "Jamaica", countryCode: "jm", population: 670_000, centre: { lat: 17.9714, lng: -76.7931 }, importance: 0.75 });
export const CHELSEA_MA = ABROAD({ id: "chelsea-ma", name: "Chelsea", english: "Chelsea", kind: "city", country: "United States", countryCode: "us", population: 40_000, centre: { lat: 42.3918, lng: -71.0328 } });
export const WASHINGTON_DC = ABROAD({ id: "washington-dc", name: "Washington", english: "Washington", kind: "capital", country: "United States", countryCode: "us", population: 690_000, centre: { lat: 38.8951, lng: -77.0364 }, importance: 0.9 });
export const WELLINGTON_NZ = ABROAD({ id: "wellington-nz", name: "Wellington", english: "Wellington", kind: "capital", country: "New Zealand", countryCode: "nz", population: 215_000, centre: { lat: -41.2866, lng: 174.7756 }, importance: 0.8 });
export const HAMILTON_BERMUDA = ABROAD({ id: "hamilton-bermuda", name: "Hamilton", english: "Hamilton", kind: "capital", country: "Bermuda", countryCode: "bm", population: 1_000, centre: { lat: 32.2949, lng: -64.7814 } });
export const HAMILTON_ONTARIO = ABROAD({ id: "hamilton-ontario", name: "Hamilton", english: "Hamilton", kind: "city", country: "Canada", countryCode: "ca", population: 570_000, centre: { lat: 43.2557, lng: -79.8711 } });
export const RICHMOND_VA = ABROAD({ id: "richmond-va", name: "Richmond", english: "Richmond", kind: "city", country: "United States", countryCode: "us", population: 226_000, centre: { lat: 37.5407, lng: -77.436 } });
export const DENTON_TX = ABROAD({ id: "denton-tx", name: "Denton", english: "Denton", kind: "city", country: "United States", countryCode: "us", population: 150_000, centre: { lat: 33.2148, lng: -97.1331 } });
export const CAMBRIDGE_MA = ABROAD({ id: "cambridge-ma", name: "Cambridge", english: "Cambridge", kind: "city", country: "United States", countryCode: "us", population: 118_000, centre: { lat: 42.3736, lng: -71.1097 } });
export const MANCHESTER_NH = ABROAD({ id: "manchester-nh", name: "Manchester", english: "Manchester", kind: "city", country: "United States", countryCode: "us", population: 115_000, centre: { lat: 42.9956, lng: -71.4548 } });

// ── What each service answers ────────────────────────────────────────────────

/**
 * Nominatim, asked with `countrycodes=gb`, by the query as typed (trimmed,
 * lowercased, spaces collapsed). Anything absent answers `[]`.
 */
export const NOMINATIM_UK: Record<string, FatPlace[]> = {
  london: [GREATER_LONDON],
  londn: [GREATER_LONDON],
  camden: [CAMDEN],
  hackney: [HACKNEY],
  highbury: [HIGHBURY],
  hammersmith: [HAMMERSMITH],
  kingston: [KINGSTON_UPON_THAMES, KINGSTON_DORSET, KINGSTON_BAGPUIZE],
  "kingston upon thames": [KINGSTON_UPON_THAMES],
  richmond: [RICHMOND_UPON_THAMES, RICHMOND_NYORKS],
  "richmond upon thames": [RICHMOND_UPON_THAMES],
  chelsea: [CHELSEA_LONDON],
  watford: [WATFORD_BOROUGH, WATFORD_TOWN],
  swindon: [SWINDON_BOROUGH, SWINDON_TOWN],
  middlesex: [MIDDLESEX],
  kent: [KENT],
  essex: [ESSEX],
  yorkshire: [YORKSHIRE],
  wales: [WALES],
  scotland: [SCOTLAND],
  "northern ireland": [NORTHERN_IRELAND],
  lewis: [ISLE_OF_LEWIS],
  "isle of lewis": [ISLE_OF_LEWIS],
  cambridge: [CAMBRIDGE],
  manchester: [MANCHESTER],
  leeds: [LEEDS],
  brighton: [BRIGHTON],
  hayes: [HAYES_HILLINGDON, HAYES_BROMLEY],
  denton: [DENTON_GM, DENTON_KENT, DENTON_NORFOLK],
  "denton manchester": [DENTON_GM],
  washington: [WASHINGTON_TW, WASHINGTON_WS],
  wellington: [WELLINGTON_TELFORD, WELLINGTON_SOMERSET],
  hamilton: [HAMILTON_SL],
  newport: [NEWPORT_WALES, NEWPORT_IOW, NEWPORT_SHROPSHIRE],
  perth: [PERTH_SCOTLAND],
  boston: [BOSTON_LINCS],
  preston: [PRESTON_LANCS, PRESTON_DORSET],
  scarborough: [SCARBOROUGH],
  ireland: [IRELAND_BEDS],
  knowles: [KNOWLES_LOCALITY],
  "new york": [NEW_YORK_LINCS],
  birmingham: [BIRMINGHAM],
};

/**
 * Nominatim worldwide (`limit=10`, no country limit), the same keys. A UK
 * answer appears here too, as it does on the real service, ordered by
 * importance; for "Kingston", "Washington", "Wellington" and "Hamilton" the
 * real world top ten held no UK place at all (spec 2.4), and nor do these.
 */
export const NOMINATIM_WORLD: Record<string, FatPlace[]> = {
  london: [GREATER_LONDON],
  londn: [GREATER_LONDON],
  kingston: [KINGSTON_JAMAICA],
  washington: [WASHINGTON_DC],
  wellington: [WELLINGTON_NZ],
  hamilton: [HAMILTON_ONTARIO, HAMILTON_BERMUDA],
  richmond: [RICHMOND_VA, RICHMOND_NYORKS],
  chelsea: [CHELSEA_MA, CHELSEA_LONDON],
  denton: [DENTON_TX, DENTON_GM],
  boston: [BOSTON_MA, BOSTON_LINCS],
  perth: [PERTH_WA, PERTH_SCOTLAND],
  cambridge: [CAMBRIDGE_MA, CAMBRIDGE],
  manchester: [MANCHESTER_NH, MANCHESTER],
  ireland: [IRELAND, IRELAND_BEDS],
  paris: [PARIS],
  lisbon: [LISBON],
  "new york": [NEW_YORK, NEW_YORK_LINCS],
  vilnius: [VILNIUS],
  "united states": [UNITED_STATES],
  belarus: [BELARUS],
  reykjavik: [REYKJAVIK],
  knowles: [KNOWLES_LOCALITY],
  newport: [NEWPORT_WALES],
  preston: [PRESTON_LANCS],
  scarborough: [SCARBOROUGH],
  hayes: [HAYES_HILLINGDON],
};

/**
 * postcodes.io's UK place list (`/places?q=`): every UK place above, searched
 * by the START of its name, as the real endpoint does. So "sex" lists Sexhow
 * (a hamlet whose name merely begins with the word) and "rich" lists both
 * Richmonds. Council areas, counties and nations are not populated places and
 * are not in it, exactly as on the real service.
 */
export const POSTCODES_IO_PLACES: FatPlace[] = [
  GREATER_LONDON,
  HIGHBURY,
  HAMMERSMITH,
  CHELSEA_LONDON,
  HAYES_HILLINGDON,
  HAYES_BROMLEY,
  WATFORD_TOWN,
  SWINDON_TOWN,
  CAMBRIDGE,
  MANCHESTER,
  LEEDS,
  BRIGHTON,
  DENTON_GM,
  DENTON_KENT,
  DENTON_NORFOLK,
  WASHINGTON_TW,
  WASHINGTON_WS,
  WELLINGTON_SOMERSET,
  WELLINGTON_TELFORD,
  HAMILTON_SL,
  NEWPORT_WALES,
  NEWPORT_IOW,
  NEWPORT_SHROPSHIRE,
  PERTH_SCOTLAND,
  BOSTON_LINCS,
  PRESTON_LANCS,
  PRESTON_DORSET,
  SCARBOROUGH,
  KINGSTON_DORSET,
  KINGSTON_BAGPUIZE,
  { ...KINGSTON_UPON_THAMES, kind: "town", shape: undefined, name: "Kingston upon Thames" },
  { ...RICHMOND_UPON_THAMES, kind: "suburb", shape: undefined, name: "Richmond" },
  RICHMOND_NYORKS,
  IRELAND_BEDS,
  KNOWLES_LOCALITY,
  NEW_YORK_LINCS,
  SEXHOW,
  GRIMSBY,
  BIRMINGHAM,
];

/**
 * 🛑 THE BETA'S OWN ANSWERS, NOT DRAWN ONES (fat-places-1107). For these words
 * the fakes answer with what the real geocoder gave the beta, copied from its
 * `directory_places` table on 7 Nov 2026 (`_fat-real-places.json`): the UK
 * call's answers, then the world call's, duplicates, fuzzy guesses ("sex" as
 * Selangor), missing populations and all. Shapes abroad are left out; only
 * the chosen place's shape decides who is inside, and none of these chooses a
 * place abroad. Middlesex, Yorkshire and Westmorland are Nominatim's raw
 * answers (`RAW_NOMINATIM_UK`): boundaries of type "traditional".
 */
const REAL_UK = REAL.uk as unknown as Record<string, FatPlace[]>;
const REAL_WORLD = REAL.world as unknown as Record<string, FatPlace[]>;
for (const [k, list] of Object.entries(REAL_UK)) NOMINATIM_UK[k] = list;
for (const [k, list] of Object.entries(REAL_WORLD)) {
  if (list.length > 0) NOMINATIM_WORLD[k] = list;
  else delete NOMINATIM_WORLD[k];
}
// "Denton Manchester" names the same Denton the beta stored for "denton".
NOMINATIM_UK["denton manchester"] = REAL_UK.denton!.filter((p) => p.county === "Greater Manchester").slice(0, 1);
/** Nominatim's own jsonv2 answers, served as they came (`countrycodes=gb`). */
export const RAW_NOMINATIM_UK = REAL.raw as unknown as Record<string, unknown[]>;
for (const k of Object.keys(RAW_NOMINATIM_UK)) delete NOMINATIM_UK[k];
/** The same for the world call, for the searches fat-names-1108 fetched
 *  ("isle of wight", "oxford uk", "caerdydd", "galway" and others). */
export const RAW_NOMINATIM_WORLD = REAL.rawWorld as unknown as Record<string, unknown[]>;
for (const k of Object.keys(RAW_NOMINATIM_WORLD)) delete NOMINATIM_WORLD[k];

/** postcodes.io's local_type for each kind, as OS Open Names words it. */
export const POSTCODES_IO_LOCAL_TYPE: Partial<Record<PlaceKind, string>> = {
  city: "City",
  town: "Town",
  suburb: "Suburban Area",
  village: "Village",
  hamlet: "Hamlet",
  locality: "Other Settlement",
};

/** A full postcode or district postcodes.io knows, with its centroid. */
export type FatPostcode = { postcode: string; lat: number; lng: number; district: string; ward?: string };

/**
 * Postcodes (`/postcodes/:pc`) and districts (`/outcodes/:oc`). Anything else
 * answers 404, as an unknown postcode does ("ZZ99 9ZZ").
 *
 * 🛑 N1 9GU IS THE OUTAGE TEST'S AND NOBODY ELSE'S. A postcode that has once
 * been looked up may be answered from the server's own cache, so the spec that
 * proves "postcode lookup down" needs one no other spec has asked for.
 */
export const POSTCODES: FatPostcode[] = [
  { postcode: "N5 2TX", lat: 51.558946, lng: -0.092603, district: "Islington", ward: "Highbury" },
  { postcode: "CB2 1TN", lat: 52.2025, lng: 0.1218, district: "Cambridge" },
  { postcode: "N1 9GU", lat: 51.5355, lng: -0.124, district: "Islington" },
  { postcode: "SW1A 1AA", lat: 51.501009, lng: -0.141588, district: "Westminster" },
];

export const OUTCODES: FatPostcode[] = [
  { postcode: "N5", lat: 51.5536, lng: -0.0975, district: "Islington" },
  { postcode: "N1", lat: 51.5385, lng: -0.0988, district: "Islington" },
  { postcode: "CB2", lat: 52.1868, lng: 0.1292, district: "Cambridge" },
];

/**
 * 🛑 THE PLACE THE OUTAGE SPECS INVENT, BECAUSE A REAL ONE WOULD BE CACHED.
 * Failures are never cached and successes are, durably (spec 2.4), so a place
 * any spec has once found would be answered from the cache with the geocoder
 * down, and "Place search isn't working just now" could never show. The
 * outage specs type a fresh name each run: "Dentonx" and five random letters,
 * which both fakes answer as a town in Greater Manchester at Denton's centre.
 */
export const OUTAGE_PLACE_PATTERN = /^dentonx[a-z]{5}$/;
export const outagePlace = (q: string): FatPlace =>
  UK({ ...DENTON_GM, id: `outage-${q}`, name: q.charAt(0).toUpperCase() + q.slice(1), english: q.charAt(0).toUpperCase() + q.slice(1) });

/** The fakes' failure modes (spec 2.5): what a spec can switch them to. */
export type GeocoderMode = "up" | "timeout" | "429" | "slow";
export type PostcodesMode = "up" | "down";

/** How long "timeout" holds a request, and how long "slow" delays an answer. */
export const TIMEOUT_HOLD_MS = 20_000;
export const SLOW_DELAY_MS = 1_200;

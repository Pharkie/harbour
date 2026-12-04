# Captured geocoder responses

Real response bodies, saved verbatim from the live services on **2026-08-07**.
They exist so the test suite can stop calling the internet without the parsers
losing their only contact with reality.

| File | Request |
|---|---|
| `nominatim-athens-gr.json` | `GET nominatim.openstreetmap.org/search?q=Athens, GR&format=json&limit=1` |
| `postcodesio-sw1a1aa.json` | `GET api.postcodes.io/postcodes/SW1A 1AA` |
| `postcodesio-n51aa-terminated.json` | `GET api.postcodes.io/postcodes/N5 1AA` |

**Do not hand-edit these.** Their whole value is that nobody wrote them: a
fixture someone typed proves the parser agrees with its author, which is what
the reality-check rule in CLAUDE.md exists to stop. Re-capture with the exact
requests above if a provider changes shape.

Two things they record that are easy to get wrong from imagination:

- **Nominatim returns `lat`/`lon` as STRINGS**, not numbers, and calls it `lon`
  rather than `lng`. The parser converts both; a hand-written fixture using
  numbers would let a broken conversion pass.
- **`N5 1AA` is a TERMINATED postcode** — retired in December 1992 — so
  postcodes.io answers `404` with a `terminated` block rather than a `result`.
  It is used all over the work-locations tests as a stand-in for "a valid
  postcode", which is fine for format validation but means those tests have
  never geocoded anything. `SW1A 1AA` is the live one.

## Captured 2026-09-04

Three more, taken with Harbour's own `User-Agent`, one request each, more than
a second apart — the exact strings the address forms send, which is why they
are not the same queries as the 2026-08-07 set.

| File | Request |
|---|---|
| `nominatim-athens-greece.json` | `GET nominatim.openstreetmap.org/search?q=Athens, Greece&format=json&limit=1` |
| `nominatim-aversa-italy.json` | `GET nominatim.openstreetmap.org/search?q=Aversa, Italy&format=json&limit=1` |
| `nominatim-london.json` | `GET nominatim.openstreetmap.org/search?q=London&format=json&limit=1` |

These are the provenance for `src/db/seed-geocode-cache.ts`, which puts the same
answers into `geocode_cache` so the e2e suite never asks OpenStreetMap. Diff the
numbers in that file against these bytes rather than trusting either.

Two things they record:

- **Nominatim answers in the local language.** Athens comes back as `Αθήνα, …`,
  not "Athens, Greece" — a `display_name` written from imagination would have
  said the latter.
- **`class` is not always `place`.** Aversa and London are `boundary`, Athens is
  `place`. It matters for `parsePlaceResult` in `services/directory.ts`, which
  routes a boundary by bounding box and a place by radius.

## Captured 2026-09-06 — where an answer IS

For the placed country (`lib/placed-country.ts`): Harbour asks Nominatim
with `addressdetails=1&accept-language=en` and reads the country off
`address.country_code` and the UK nation off `address.state`; postcodes.io's
`country` is the nation. Harbour's own `User-Agent`, one request each, more
than a second apart.

| File | Request |
|---|---|
| `nominatim-addr-athens-greece.json` | `…/search?q=Athens, Greece&format=json&limit=1&addressdetails=1&accept-language=en` |
| `nominatim-addr-aversa-italy.json` | `…/search?q=Aversa, Italy&…` |
| `nominatim-addr-london.json` | `…/search?q=London&…` |
| `nominatim-addr-edinburgh-uk.json` | `…/search?q=Edinburgh, United Kingdom&…` |
| `nominatim-addr-cardiff.json` | `…/search?q=Cardiff&…` |
| `nominatim-addr-belfast-uk.json` | `…/search?q=Belfast, United Kingdom&…` |
| `nominatim-addr-carrickmara-co-clare.json` | `…/search?q=Carrickmara co.clare&…` — **an invented town typed with a county and no country**: answers County Clare, Ireland |
| `nominatim-addr-carrickmara-uk.json` | `…/search?q=Carrickmara, United Kingdom&…` — answers a lodge in Essex: why a typed country is not simply appended |
| `nominatim-addr-dublin-uk.json` | `…/search?q=Dublin, United Kingdom&…` — answers a hamlet in Highland: the same lesson |
| `nominatim-reverse-carrickmara.json` | `…/reverse?lat=52.741&lon=-9.512&format=json&addressdetails=1&accept-language=en&zoom=10` — ONE object, not an array |
| `postcodesio-outcode-bt60.json` | `GET api.postcodes.io/outcodes/BT60` — `country` is an ARRAY here |
| `postcodesio-outcode-sy10.json` | `GET api.postcodes.io/outcodes/SY10` — `["England","Wales"]`: a district that straddles the border |

Three things they record:

- **Nominatim's `country_code` is lower case** (`"gb"`, `"ie"`) and is the one
  language-free field; `country` is whatever `accept-language` asks for.
- **`state` is a UK nation only in the UK.** Athens carries `"state": "Attica"`,
  which is why the nation is read only when the code is `gb`.
- **"Carrickmara co.clare, United Kingdom" answered `[]`** at capture (not saved:
  an empty array is its own fixture), though the same query has placed a pin
  in County Clare before. A forward query is not stable, which is why the
  backfill derives an already-mapped member from the PIN, by reverse lookup.

The same day, four answers for addresses that cannot be placed, behind the
seed's rows in `src/db/seed-geocode-cache.ts`:

| File | Request |
|---|---|
| `nominatim-addr-st-helier-jersey.json` | `…/search?q=St Helier, Jersey&…` — `country_code` `je`: the seeded Jersey member's town |
| `nominatim-est-harlow-nova-scotia.json` | `…/search?q=Est Harlow, Nova Scotia, Canada…` — `[]`: an invented town, misspelt |
| `postcodesio-je23js.json` | `GET api.postcodes.io/postcodes/JE2 3JS` — `200` with null coordinates (see the last section) |
| `postcodesio-mi69re.json` | `GET api.postcodes.io/postcodes/MI6 9RE` — `404`: a postcode that does not exist |

## Captured 2026-09-06 — the postcodes the tests type

Captured one request each from `api.postcodes.io`. `playwright.config.ts`
points the e2e server's lookups at a dead socket (`POSTCODES_IO_BASE_URL`) and
`src/db/seed-geocode-cache.ts` seeds the answers an e2e spec types, so the specs
pass out of `geocode_cache` or not at all: neither the merge gate nor CI makes a
real GET. The integration tests type theirs through the fetch stub.

| File | Request | Typed by |
|---|---|---|
| `postcodesio-sw47aa.json` | `GET api.postcodes.io/postcodes/SW4 7AA` | `directory.spec.ts`, `account-profile-no-silent-loss.spec.ts` |
| `postcodesio-n52tx.json` | `GET api.postcodes.io/postcodes/N5 2TX` | `account-postcode.integration.test.ts` |
| `postcodesio-outcode-n5.json` | `GET api.postcodes.io/outcodes/N5` | `directory.spec.ts` (the main search box) |
| `postcodesio-w69ye.json` | `GET api.postcodes.io/postcodes/W6 9YE` | `work-locations.integration.test.ts` |

### The seeded members' districts are in `src/db/fixtures/`

The postcodes above are ones a **test** types. There is a second set that the
**seed** types: a spec that edits a seeded member's address and PATCHes it back
in a `finally` re-geocodes whatever district that member is in. The member is
chosen by index, so the postcode is a property of the seed and of whatever ran
earlier, not of the spec.

So the set is closed at its source: **all 30 distinct UK districts in
`src/db/fixtures/members.json`**, captured verbatim into
`src/db/fixtures/postcodesio-outcodes.json` by

```
bun scripts/dev/capture-geocode-fixtures.ts
```

`src/db/seed-geocode-cache.ts` derives its cache rows from those bytes through
the app's own `placeFromPostcodesIo`, so no coordinate or nation is hand-typed.
A spec that moves a seeded member should **assert the member is back on the
map**, so that a district that is not captured is reported by the spec that
causes it, rather than by a zoom assertion three files away.

Two things they record:

- **An outcode answers in ARRAYS.** `N5` carries `"admin_district":
  ["Hackney","Islington"]` and `"country": ["England"]`, where a full postcode
  carries plain strings. `fetchPostcodesIo` records no `display_name` for an
  outcode for exactly that reason, and `placeFromPostcodesIo` reads both shapes.
- **`JE2 3JS` is not in the cache.** postcodes.io answers it `200` with
  `"country": "Channel Islands"` and **null coordinates**
  (`postcodesio-je23js.json`) — so it is neither a hit nor a 404 — but the
  seeded Jersey member never reaches this service at all: `crownDependencyOf`
  in `src/lib/placed-country.ts` routes a JE/GY postcode to Nominatim before
  the postcode service is asked.

## Captured 2026-11-05: Find a Therapist's place lookups

The exact requests `services/directory-places.ts` sends (`nominatimSearchUrl`,
`ukPlaceList`), with Harbour's own `User-Agent`, more than a second apart.
They are what `tests/unit/directory-places.test.ts` parses.

| File | Request |
|---|---|
| `directory-nominatim-london-gb.json` | `…/search?q=london&format=jsonv2&limit=10&addressdetails=1&extratags=1&namedetails=1&polygon_geojson=1&polygon_threshold=0.0005&accept-language=en&countrycodes=gb` |
| `directory-nominatim-denton-world.json` | the same, `q=denton`, no `countrycodes` |
| `directory-postcodesio-places-denton.json` | `GET api.postcodes.io/places?q=denton&limit=20` |

What they record:

- **`format=jsonv2` calls the OSM class `category`, not `class`** (plain
  `format=json` says `class`). The directory read `class` and so dropped every
  real answer; the e2e fake geocoder said `class` too, so nothing caught it
  until the beta.
- postcodes.io's place list carries no `population`.

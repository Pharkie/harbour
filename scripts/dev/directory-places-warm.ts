#!/usr/bin/env bun
/**
 * FIND A THERAPIST'S KNOWN AREAS, LOOKED UP ONCE AND PINNED
 * (docs/find-a-therapist-spec.md, 2.4).
 *
 * Every area on lib/directory-known-places.ts (Greater London, the boroughs,
 * the counties, the nations, the countries) costs one geocoder call the first
 * time anyone searches it, and its answer is then stored pinned, never
 * evicted. This makes those first calls now, one at a time, through the
 * directory's own lookup and the shared Nominatim gate (one a second), so no
 * visitor waits for them.
 *
 * Dry run by default: lists the areas with no stored answer. `--commit` looks
 * them up. Re-runnable: a stored area is skipped, and one the geocoder did not
 * answer in time is reported and left for the next run.
 *
 * On the box, in Harbour's container (skill `box-work`):
 *
 *   bun scripts/dev/directory-places-warm.ts            # what is missing
 *   bun scripts/dev/directory-places-warm.ts --commit   # look them up (~6 minutes)
 *   bun scripts/dev/directory-places-warm.ts --refresh yorkshire,middlesex
 *                                    # ask again for these, overwriting their rows
 *
 * `--refresh` takes words as typed, comma-separated: each is looked up afresh
 * and its stored answer replaced (pinned stays pinned). A refresh the geocoder
 * does not answer leaves the old row as it was.
 */
import { knownAreas } from "../../src/lib/directory-known-places.js";
import { searchWords } from "../../src/lib/directory-search.js";
import { lookupPlace, storedPlaceKeys } from "../../src/services/directory-places.js";

const commit = process.argv.includes("--commit");
const refreshAt = process.argv.indexOf("--refresh");

if (refreshAt >= 0) {
  const names = (process.argv[refreshAt + 1] ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) {
    console.error("--refresh needs words, comma-separated: --refresh yorkshire,middlesex");
    process.exit(2);
  }
  let bad = 0;
  for (const name of names) {
    // Staff: the per-visitor limit does not apply to this one-off.
    const r = await lookupPlace(name, { ip: "unknown", staff: true, refresh: true });
    if (r.status !== "found") bad++;
    console.log(`  ${r.status.padEnd(5)} ${name}${r.status === "found" ? ` → ${r.lineName} (${r.chosen.kind}${r.chosen.shape ? ", with its boundary" : ""})` : ""}`);
    await Bun.sleep(1100);
  }
  process.exit(bad > 0 ? 1 : 0);
}

const areas = knownAreas().map(([name, kind]) => ({ name, kind, key: searchWords(name).join(" ") }));
const stored = await storedPlaceKeys(areas.map((a) => a.key));
const missing = areas.filter((a) => !stored.has(a.key));

console.log(`${areas.length} known areas, ${areas.length - missing.length} stored, ${missing.length} to look up.`);
if (!commit) {
  for (const a of missing) console.log(`  ${a.kind.padEnd(8)} ${a.name}`);
  console.log(missing.length > 0 ? "Dry run. --commit looks them up." : "Nothing to do.");
  process.exit(0);
}

let found = 0;
let none = 0;
let failed = 0;
for (const a of missing) {
  // Staff: the per-visitor limit does not apply to this one-off.
  const r = await lookupPlace(a.name, { ip: "unknown", staff: true });
  if (r.status === "found") found++;
  else if (r.status === "none") none++;
  else failed++;
  console.log(`  ${r.status.padEnd(5)} ${a.name}`);
  // The gate spaces calls a second apart; this keeps the script from
  // queueing ahead of visitors' searches.
  await Bun.sleep(1100);
}
console.log(`Done: ${found} stored, ${none} unknown to the geocoder, ${failed} not answered (run again for these).`);
process.exit(failed > 0 ? 1 : 0);

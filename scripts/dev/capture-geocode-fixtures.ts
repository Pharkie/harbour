#!/usr/bin/env bun
/**
 * CAPTURE THE POSTCODE SERVICE'S ANSWER FOR EVERY DISTRICT THE DEV SEED USES.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * 🛑 THE E2E SUITE MAY NOT TALK TO api.postcodes.io — `playwright.config.ts`
 * points `POSTCODES_IO_BASE_URL` at a dead socket, the same arrangement
 * Nominatim has. Everything the suite needs therefore has
 * to be in `geocode_cache`, and the specs' own postcodes are the easy half:
 * they are literals, so they can be grepped and seeded by hand.
 *
 * THE HARD HALF HAS NO LITERAL ANYWHERE. A spec that edits a seeded member's
 * address PATCHes it back in a `finally` — and that restore RE-GEOCODES
 * whatever postcode the seed gave that member. The member is chosen by INDEX out of the People
 * list, so the postcode is a property of the seed and of whatever ran earlier
 * in the suite. Across runs of the same tree that index lands on different
 * districts (`N1`, `E1`, `M1`, `RG1`): sorting the list makes the ORDER stable
 * but not the SET, because specs before it create and erase people.
 *
 * Chasing that by hand is a losing game, and losing it is expensive: an
 * unanswered lookup makes `placementOf` write a null latitude, the member drops
 * off the directory map for the rest of the run, and the failure surfaces
 * somewhere else entirely, in a directory spec three files away.
 *
 * So this closes the set at the source: **every distinct UK postcode in
 * `src/db/fixtures/members.json`**, which is 30 outward codes across the 700
 * fixture members. Seed them all and no index can land on an unanswerable one,
 * whatever the suite does to the population first.
 *
 * ── WHAT IT WRITES ──────────────────────────────────────────────────────────
 * `src/db/fixtures/postcodesio-outcodes.json` — the RESPONSE BODIES, verbatim,
 * keyed by outward code. `src/db/seed-geocode-cache.ts` derives its cache rows
 * from them through the app's own `placeFromPostcodesIo`, so no coordinate and
 * no nation in this repo is hand-typed: one side of the assertion is the real
 * artefact (the reality-check rule in CLAUDE.md).
 *
 * ── RUNNING IT ──────────────────────────────────────────────────────────────
 *     bun scripts/dev/capture-geocode-fixtures.ts
 *
 * One request per outcode, a second apart — postcodes.io publishes no ceiling,
 * but 30 requests in a burst is not how to stay welcome. It is a DEVELOPER
 * tool: nothing in the app, the gate or the deploy runs it. Re-run it when the
 * fixture file gains a town in a district that is not already here, which the
 * seed's own guard below will tell you about.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const MEMBERS = join(ROOT, "src/db/fixtures/members.json");
const OUT = join(ROOT, "src/db/fixtures/postcodesio-outcodes.json");
const BASE = "https://api.postcodes.io";

type FixtureMember = { location?: string; postcode?: string };

/** Every distinct UK outward code the dev seed writes onto a member.
 *
 *  UK-only, and for the same reason `postcodeFor` in fixture-residence.ts is:
 *  the fixture carries a real LOCAL postal code for a non-UK town ("20121",
 *  "75001"), which the members table does not hold and this service does not
 *  know. The country is the trailing token of `location`, "UK" as shorthand. */
export function fixtureOutcodes(rows: FixtureMember[]): string[] {
  const uk = rows.filter((r) => (r.location ?? "").trim().endsWith("UK"));
  return [...new Set(uk.map((r) => (r.postcode ?? "").trim()).filter(Boolean))].sort();
}

if (import.meta.main) {
  const rows = JSON.parse(readFileSync(MEMBERS, "utf8")) as FixtureMember[];
  const outcodes = fixtureOutcodes(rows);
  console.log(`${rows.length} fixture members → ${outcodes.length} distinct UK districts\n`);

  const captured: Record<string, unknown> = {
    _captured: `${new Date().toISOString().slice(0, 10)}, live ${BASE}. Regenerate: bun scripts/dev/capture-geocode-fixtures.ts`,
    _why: "every distinct UK postcode in src/db/fixtures/members.json, so a seeded member's address can be re-geocoded out of the cache when a spec restores it. See the header of the capture script.",
  };

  for (const [i, outcode] of outcodes.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1000));
    const url = `${BASE}/outcodes/${encodeURIComponent(outcode)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { status?: number; result?: { latitude?: number; country?: unknown } };
    // 🛑 A 404 IS A RESULT AND AN OUTAGE IS NOT. A district the service does not
    // know would be a real (negative) answer worth recording; anything else means
    // the capture is incomplete, and half a fixture file is worse than none —
    // the seed would go quiet about exactly the districts that failed.
    if (res.status !== 200 && res.status !== 404) {
      throw new Error(`${url} answered ${res.status}. Nothing written; run it again when the service is up.`);
    }
    captured[outcode] = body;
    console.log(`  ${outcode.padEnd(5)} ${res.status}  ${body.result?.latitude ?? "(no result)"}  ${JSON.stringify(body.result?.country ?? null)}`);
  }

  writeFileSync(OUT, `${JSON.stringify(captured, null, 2)}\n`);
  console.log(`\nWrote ${OUT}`);
  console.log("src/db/seed-geocode-cache.ts derives its rows from this; nothing needs typing by hand.");
}

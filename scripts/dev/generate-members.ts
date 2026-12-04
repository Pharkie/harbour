// Generate a deterministic, realistic synthetic ~700-member demo dataset for
// the Harbour admin. Fully synthetic (no PII). Names come from faker across
// several locales (mostly UK English, the rest European — a realistic mix for
// a UK society with international members), with GLOBALLY-UNIQUE surnames so no
// surname repeats. Distributions (tier/status/dates/accreditation/"sees") are
// plausible. Re-run: `bun run gen:members`. Output: src/admin/members.fixture.json.
//
// This is the dev/demo seed only. Real member data is handled separately at
// actual migration time.
import { mkdirSync, writeFileSync } from "node:fs";

import { Faker, base, de, en, en_GB, es, fr, it, nl, sv } from "@faker-js/faker";

// Seeded PRNG for distributions, so the committed fixture is stable.
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20260526);

// Per-locale faker instances (each seeded). Weighted toward UK English.
const LOCALES = [
  { f: new Faker({ locale: [en_GB, en, base] }), w: 50, c: "UK" },
  { f: new Faker({ locale: [en, base] }), w: 12, c: "Ireland" },
  { f: new Faker({ locale: [fr, en, base] }), w: 8, c: "France" },
  { f: new Faker({ locale: [de, en, base] }), w: 8, c: "Germany" },
  { f: new Faker({ locale: [es, en, base] }), w: 7, c: "Spain" },
  { f: new Faker({ locale: [it, en, base] }), w: 6, c: "Italy" },
  { f: new Faker({ locale: [nl, en, base] }), w: 5, c: "Netherlands" },
  { f: new Faker({ locale: [sv, en, base] }), w: 4, c: "Sweden" },
];
LOCALES.forEach((l, i) => l.f.seed(20260526 + i * 101));

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)] as T;
const weighted = <T>(pairs: [T, number][]): T => {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [v, w] of pairs) if ((r -= w) <= 0) return v;
  return pairs[0]![0];
};
const date = (y: number) => `${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")} ${pick(MONTHS)} ${y}`;
const DAY = 86_400_000;
const REF = Date.UTC(2026, 4, 26); // reference "today" — keeps renewal dates coherent with the derived status
const fmtTs = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, "0")} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

const TIERS: [string, number][] = [["UK", 68], ["INTL", 27], ["STU", 5]];
// Fixture status drives coherent dates + the stored membership status the seed
// writes. "RenewingSoon" is stored as active (with a near renewal); the admin
// re-derives the display label. See deriveStatus in services/members.ts.
// No "Pending" in the demo: pending = a signup that hasn't completed first
// payment (created by the join → Stripe flow, not built). It's a real state in
// the model + lifecycle, but seeding it just produced confusing dateless rows.
const STATUSES: [string, number][] = [
  ["Active", 83],
  ["RenewingSoon", 6],
  ["NotRenewed", 7],
  ["Cancelled", 4],
];
const ACCRED: [string, number][] = [["UKCP", 55], ["BACP", 30], ["Other", 15]];

const seenLast = new Set<string>();
const seenEmail = new Set<string>();
const members = [];

for (let i = 1; i <= 700; i++) {
  const loc = weighted(LOCALES.map((l) => [l, l.w] as [(typeof LOCALES)[number], number]));
  const first = loc.f.person.firstName();
  let last = loc.f.person.lastName();
  while (seenLast.has(last)) last = loc.f.person.lastName(); // globally unique surname
  seenLast.add(last);
  const location = `${loc.f.location.city()}, ${loc.c}`;
  const modality = weighted([
    ["Existential", 50],
    ["Existential, Phenomenological", 20],
    ["Phenomenological", 12],
    ["Existential, Heideggerian", 8],
    ["Daseinsanalytic", 5],
    ["Existential, Integrative", 5],
  ] as [string, number][]);

  const tier = weighted(TIERS);
  const status = weighted(STATUSES);
  const renewal = weighted([["Auto", 85], ["Manual", 15]] as [string, number][]);
  const joinedYear = 2025 - Math.floor(Math.pow(rnd(), 1.6) * 35);
  const joined = date(joinedYear);
  // Renewal date coherent with status: not-renewed/cancelled ended in the past;
  // renewing-soon is imminent (≤45d); active is comfortably in the future
  // (beyond the service's 60-day renewal-soon window).
  const renews =
    status === "NotRenewed"
      ? fmtTs(REF - (30 + Math.floor(rnd() * 370)) * DAY)
      : status === "Cancelled"
        ? fmtTs(REF - (10 + Math.floor(rnd() * 200)) * DAY)
        : status === "RenewingSoon"
          ? fmtTs(REF + (2 + Math.floor(rnd() * 43)) * DAY)
          : fmtTs(REF + (90 + Math.floor(rnd() * 410)) * DAY);

  const sees: string[] = [];
  if (rnd() < 0.85) sees.push("Individuals");
  if (rnd() < 0.35) sees.push("Couples");
  if (rnd() < 0.2) sees.push("Groups");
  if (rnd() < 0.5) sees.push("Online");
  if (sees.length === 0) sees.push("Individuals");
  // A subset offer supervision — surfaced in the directory so the "Find a
  // therapist" register also serves people looking for a supervisor.
  if (rnd() < 0.28) sees.push("Supervision");

  // Accents transliterate ("Aimé" → "aime") rather than drop.
  let email = `${first}.${last}@example.org`.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9.@]/g, "");
  if (seenEmail.has(email)) email = email.replace("@", `${i}@`);
  seenEmail.add(email);

  members.push({ id: String(i), first, last, email, tier, status, renewal, renews, joined, accreditation: weighted(ACCRED), sees, location, modality });
}

mkdirSync("src/db/fixtures", { recursive: true });
writeFileSync("src/db/fixtures/members.json", JSON.stringify(members, null, 0) + "\n");
console.log(`Wrote ${members.length} members · ${seenLast.size} unique surnames`);

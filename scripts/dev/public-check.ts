/**
 * `bun run public:check`: what would go public today, and what in it must
 * not (docs/open-source-split.md, phase 1).
 *
 *   bun run public:check                 the tree: a summary by category
 *   bun run public:check --full          ...and every finding and outside file
 *   bun run public:check --diff A..B     only lines a range's commits add, and their messages
 *                 ... --not-on origin    leaving out commits a branch of that remote holds (`any`: of any remote)
 *   bun run public:check --json          machine-readable
 *   bun run public:check --strict        exit 1 on any finding (phase 7 on)
 *   bun run public:check --tree <dir>    every tracked file of a committed public cut
 *
 * Report mode (the default) always exits 0.
 *
 * ALLOWLIST below holds the findings that are not leaks: each names the exact
 * text it lets through, the paths it applies to and why. Never a whole
 * category or folder; the same text anywhere else is still reported.
 */
import { globToRegex, groupOutside, parseManifest, summarise, type Finding } from "../lib/public-guard";
import { allDetectors, loadDenylist, readManifest, repoRoot, scanRange, scanTree } from "../lib/public-guard-io";

export interface AllowEntry {
  /** The exact matched text (or texts) this lets through. */
  match: string | readonly string[];
  /** Manifest-style globs the entry applies to; `**` is anywhere. */
  paths: readonly string[];
  /** Why this match is not a leak. */
  reason: string;
}

/** Public buildings' postcodes: the brief's choice for a synthetic person's
 *  address, since no person lives at any of them.
 *
 *  The other convention for a synthetic postcode needs no entry: keep the real
 *  outward code and take the inward letters from C I K M O V ("N11 2CK"),
 *  which Royal Mail never issues, so the uk-postcode pattern skips it. */
const PUBLIC_BUILDING_POSTCODES = ["SW1A 1AA", "SW1A 2AA", "EC1A 1BB", "EH99 1SP", "CF99 1SN"];

export const ALLOWLIST: readonly AllowEntry[] = [
  {
    match: [
      "173.245.48.0", "103.21.244.0", "103.22.200.0", "103.31.4.0", "141.101.64.0", "108.162.192.0",
      "190.93.240.0", "188.114.96.0", "197.234.240.0", "198.41.128.0", "162.158.0.0", "104.16.0.0",
      "104.24.0.0", "172.64.0.0", "131.0.72.0",
    ],
    paths: ["src/lib/cloudflare-ips.ts"],
    reason: "Cloudflare's published IPv4 ranges (cloudflare.com/ips-v4)",
  },
  {
    match: PUBLIC_BUILDING_POSTCODES,
    paths: ["**"],
    reason: "a public building's postcode, the brief's stand-in for a synthetic person's address (Buckingham Palace, Downing Street, Holyrood, the Senedd)",
  },
  {
    match: "N5 1AA",
    paths: ["**"],
    reason: "a postcode terminated in 1992 (tests/fixtures/geocode): nobody's address",
  },
  {
    match: "BS8 1TH",
    paths: ["**"],
    reason: "the University of Bristol's postcode, a public institution's",
  },
  {
    match: "JE2 3JS",
    paths: ["src/db/seed.ts", "src/db/seed-geocode-cache.ts", "tests/unit/home-address.test.ts"],
    reason: "a synthetic seed member's place, pinned by a recorded geocoder response (tests/fixtures/geocode)",
  },
  {
    match: "SW4 7AA",
    paths: [
      "src/db/seed-geocode-cache.ts",
      "tests/e2e/account-profile-no-silent-loss.spec.ts",
      "tests/e2e/directory.spec.ts",
      "tests/fixtures/geocode/README.md",
      "tests/fixtures/geocode/postcodesio-sw47aa.json",
      "tests/integration/directory-optin-publishes-home.integration.test.ts",
      "tests/integration/directory-privacy.integration.test.ts",
    ],
    reason: "a geocoding test point with a recorded postcodes.io response; no person is attached to it",
  },
  {
    match: ["N1 9GU", "CB2 1TN", "TR1 2AA"],
    paths: [
      "tests/e2e/_fat-places.ts",
      "tests/e2e/find-a-therapist-outage.spec.ts",
      "tests/e2e/find-a-therapist-registers.spec.ts",
      "tests/integration/mcp-person-holds.integration.test.ts",
      "tests/integration/find-a-therapist-search-table.integration.test.ts",
    ],
    reason: "a Find a therapist search test point (a place searched from, no person attached)",
  },
  {
    match: [
      "BA4 6RU", "BB1 9BW", "BS20 6LW", "BS20 7HX", "BT44 0QW", "CB2 3NR", "CF10 2AF", "CT5 4TW",
      "DG1 3TA", "GL54 4LT", "LL77 7YR", "NE9 7YE", "RG26 5BS", "SG14 2PR", "SO31 7GL", "SO41 3QF",
    ],
    paths: ["tests/e2e/_fat-real-places.json"],
    reason: "OpenStreetMap place results (town and county shapes), recorded; no person attached",
  },
  {
    match: ["KX4 7HR", "KX5 2DE", "KX7 2PL", "RX1 4BU", "FV1A 9QD", "FV3 9QD"],
    paths: [
      "src/db/seed.ts",
      "tests/e2e/_fixtures.ts",
      "tests/e2e/renew-resilience.spec.ts",
      "tests/e2e/wizard-completion.spec.ts",
      "tests/integration/account-postcode.integration.test.ts",
      "tests/integration/donation-payment-unavailable.integration.test.ts",
      "tests/integration/gift-aid-claims.integration.test.ts",
      "tests/integration/gift-aid-guests.integration.test.ts",
      "tests/unit/gift-aid-schedule.test.ts",
      "tests/unit/gift-aid.test.ts",
      "tests/unit/required-details.test.ts",
    ],
    reason: "synthetic: KX, RX and FV are not UK postcode areas",
  },
  {
    match: ["JE2 3JS", "N5 2TX", "W6 9YE", "M34 2AP", "CF10 2AF", "IV17 0YF", "CM7 9EH"],
    paths: [
      "tests/fixtures/geocode/README.md",
      "tests/fixtures/geocode/directory-nominatim-denton-world.json",
      "tests/fixtures/geocode/nominatim-addr-cardiff.json",
      "tests/fixtures/geocode/nominatim-addr-dublin-uk.json",
      "tests/fixtures/geocode/nominatim-addr-carrickmara-uk.json",
      "tests/fixtures/geocode/postcodesio-je23js.json",
      "tests/fixtures/geocode/postcodesio-n52tx.json",
      "tests/fixtures/geocode/postcodesio-w69ye.json",
    ],
    reason: "recorded geocoder responses for a place a test searches or geocodes (a town's or street's postcode, as the provider returned it); no person is attached",
  },
  {
    match: "0800 000 000",
    paths: ["tests/e2e/account-flash-codes.spec.ts", "tests/unit/flash-codes.test.ts"],
    reason: "a phone-shaped string in a hostile-text test, nobody's number",
  },
  {
    match: "lunatide@example.comhttps",
    paths: ["scripts/pipeline/tests/test_postprocess.py"],
    reason: "an example.com address welded to a URL, the case the test exists for",
  },
  {
    match: "126.0.0.0",
    paths: [
      "tests/integration/directory-stats.integration.test.ts",
      "tests/integration/journal-stats.integration.test.ts",
      "tests/unit/directory-stats.test.ts",
      "tests/unit/journal-stats.test.ts",
    ],
    reason: "Chrome's version inside a user-agent string, not an address",
  },
  {
    match: "34.56.78.90",
    paths: ["tests/unit/agent-changes-shown.test.ts"],
    reason: "a phone number written with dots (020 34.56.78.90), the case the test exists for",
  },
  {
    match: "N5 2TX",
    paths: [
      "tests/e2e/_fat-line.ts",
      "tests/e2e/_fat-members.ts",
      "tests/e2e/_fat-places.ts",
      "tests/e2e/find-a-therapist-map.spec.ts",
      "tests/e2e/find-a-therapist-outage.spec.ts",
      "tests/e2e/find-a-therapist-places.spec.ts",
      "tests/e2e/find-a-therapist-rail.spec.ts",
      "tests/integration/find-a-therapist-search-table.integration.test.ts",
    ],
    reason: "the Find a therapist suite's geocoding test point, answered by recorded responses (tests/fixtures/geocode); no person is attached to it",
  },
  {
    match: "W6 9YE",
    paths: ["tests/integration/work-locations.integration.test.ts"],
    reason: "a work-location test point bound to a recorded postcodes.io response (tests/fixtures/geocode/postcodesio-w69ye.json); no person is attached to it",
  },
  {
    match: ["IM1 1AA", "JE2 3AB", "GY1 1AA"],
    paths: ["tests/unit/gift-aid-schedule.test.ts", "tests/unit/home-address.test.ts"],
    reason: "a Crown Dependency postcode, in a test that such an address carries no UK postcode: nobody's address",
  },
  {
    match: [
      "BN2 8AA", "CM1 1AA", "CT13 9AA", "EX4 3AA", "GU22 7AA", "HP4 1AA", "KW14 7AA", "ME1 1AA", "MK9 1AA",
      "N1 2AA", "NG31 9AA", "NW4 4BT", "OX1 1AA", "PE11 1AA", "SN26 7AA", "SW19 4AA", "TW9 1AA", "W8 5AA",
    ],
    paths: ["tests/e2e/_fat-members.ts"],
    reason: "an invented therapist's postcode in the Find a therapist suite's cast (the file's header says so); its edge cases pin these exact values",
  },
  {
    match: "SE11 5RR",
    paths: ["src/services/system-emails.ts", "tests/integration/payment-emails.integration.test.ts"],
    reason: "a public venue's postcode in an event sample (The Foundry, Oval Way)",
  },
  {
    match: "something@something.something",
    paths: ["src/lib/email-address.ts"],
    reason: "the shape of an address, in prose",
  },
  {
    match: "2.5.5.1",
    paths: ["src/lib/link-check.ts", "tests/unit/link-check.test.ts"],
    reason: "an RFC section number (RFC 4291 §2.5.5.1)",
  },
  {
    match: "3.8.7.2",
    paths: ["src/pages/api/events/[id]/calendar.ics.ts"],
    reason: "an RFC section number (RFC 5545 §3.8.7.2)",
  },
  {
    match: ["Adam", "adam"],
    paths: ["src/db/fixtures/members.json", "tests/e2e/_fat-real-places.json"],
    reason: "not the maintainer: members.json is faker-generated (fictional people with Adam as a first or last name) and _fat-real-places.json is OpenStreetMap place names (Adam Province, the village of Adam)",
  },
  {
    match: "8.8.8.8",
    paths: ["src/lib/site-routes.ts"],
    reason: "Google's public DNS resolver, as an example of an address a browser reads",
  },
  {
    match: ["N5 1AB", "N5 1AD", "N5 1AE", "N5 1UP", "CB23 6DP", "NE47 0AA", "EH1 2NG"],
    paths: ["tests/unit/fixtures/postcodes-io.json"],
    reason: "a recorded api.postcodes.io response: public geography, each postcode chosen for a lookup property, no person attached",
  },
  {
    match: "169.254.169.254",
    paths: ["**"],
    reason: "the cloud metadata address (link-local, RFC 3927), the same on every cloud and nobody's",
  },
  {
    match: [
      "10.0.0.5", "10.0.0.9", "172.16.4.1", "172.18.0.10", "192.168.1.1", "192.168.1.10",
      "100.64.0.1", "198.18.0.1", "11.0.0.1", "172.32.0.1",
    ],
    paths: [
      "src/lib/membertext.ts",
      "tests/unit/link-check.test.ts",
      "tests/unit/link-fetch.test.ts",
      "tests/unit/membertext.test.ts",
      "tests/unit/public-check-allowlist.test.ts",
      "tests/unit/stripe-api-base.test.ts",
    ],
    reason: "a private, shared (CGNAT), benchmarking or just-outside-private address in a test that refuses to fetch one, or checks a boundary of such a range",
  },
  {
    match: ["93.184.216.34", "93.184.215.14"],
    paths: ["tests/unit/link-check.test.ts", "tests/unit/link-fetch.test.ts", "tests/unit/membertext.test.ts"],
    reason: "example.com's published address (RFC 2606's domain), as a public host, and its neighbour for a range boundary",
  },
  {
    match: ["162.158.1.20", "104.23.255.1", "172.71.0.1", "104.32.0.1"],
    paths: ["tests/unit/rate-limit-ip.test.ts"],
    reason: "addresses inside Cloudflare's published ranges, and one just outside them",
  },
  {
    match: ["162.158.0.0", "162.158.1.1", "162.158.9.1", "162.158.9.2"],
    paths: ["tests/unit/verified-crawler.test.ts", "tests/integration/directory-privacy.integration.test.ts"],
    reason: "addresses inside Cloudflare's published 162.158.0.0/15, standing for a request that came through Cloudflare",
  },
  {
    match: "SEA",
    paths: ["src/services/directory-rate.ts"],
    reason: "the name of the X-SEA-Verified-Bot request header: the live Cloudflare Transform Rule sets it, so it cannot be renamed here alone",
  },
  {
    match: "SEA",
    paths: ["scripts/pipeline/lib/corpus.py", "scripts/pipeline/README.md"],
    reason: "the journal pipeline's corpus-store environment variable, SEA_JOURNAL_PDFS: set by the SEA's own deployment",
  },
  {
    match: "8.8.8.8",
    paths: ["tests/unit/safe-redirect.test.ts", "tests/unit/site-routes.test.ts"],
    reason: "Google's public DNS resolver, what `//134744072` reads as",
  },
  {
    match: ["Adam", "adam"],
    paths: ["NOTICE", "package.json"],
    reason: "the copyright holder's first name, in \"Adam Knowles\" as the licence notice and the package's author field publish it",
  },
  {
    match: ["Adam", "adam"],
    paths: ["scripts/pipeline/html_pipeline/pipe3_generate_jats.py", "src/db/fixtures/members.json"],
    reason: "a published author's name (Adam Phillips), or a first name generated by faker for a synthetic member",
  },
  {
    match: "Adam Knowles",
    paths: ["NOTICE", "package.json"],
    reason: "the copyright holder, named in the licence notice and the package's author field as they are published",
  },
  {
    match: "Society for Existential Analysis",
    paths: ["src/lib/journal-integrity.ts"],
    reason: "the journal's own former title, which the running-head check looks for in an article's text",
  },
  {
    match: ["SEA", "Society for Existential Analysis"],
    paths: ["NOTICE"],
    reason: "the licence notice names the organisation Harbour was built for, as it is published",
  },
];

/** This file, which names every match it allows. */
const SELF = "scripts/dev/public-check.ts";

const allowPaths = new Map<AllowEntry, RegExp[]>();

/** Is this finding one the allowlist lets through? */
export function allowed(f: Pick<Finding, "file" | "match">, list: readonly AllowEntry[] = ALLOWLIST): boolean {
  return list.some((e) => {
    const matches = typeof e.match === "string" ? [e.match] : e.match;
    if (!matches.includes(f.match)) return false;
    if (f.file === SELF) return true;
    let res = allowPaths.get(e);
    if (!res) allowPaths.set(e, (res = e.paths.map(globToRegex)));
    return res.some((r) => r.test(f.file));
  });
}

/** Exit code for a finished scan. A missing denylist means the denylist layer
 *  never ran, so under --strict it fails however clean the rest looks. */
export function exitCode(strict: boolean, findings: number, denylistMissing: boolean): number {
  return strict && (findings > 0 || denylistMissing) ? 1 : 0;
}

if (import.meta.main) main();

function main(): void {
  const args = process.argv.slice(2);
  const full = args.includes("--full");
  const json = args.includes("--json");
  const strict = args.includes("--strict");
  const diffAt = args.indexOf("--diff");
  const range = diffAt >= 0 ? args[diffAt + 1] : undefined;
  if (diffAt >= 0 && !range) {
    console.error("public:check: --diff needs a range, such as origin/main..HEAD");
    process.exit(2);
  }

  const notOnAt = args.indexOf("--not-on");
  const notOn = notOnAt >= 0 ? args[notOnAt + 1] : undefined;
  if (notOnAt >= 0 && (!range || !notOn || !/^[\w.-]+$/.test(notOn))) {
    console.error("public:check: --not-on goes with --diff and needs a remote's name, such as origin, or `any`");
    process.exit(2);
  }

  const treeAt = args.indexOf("--tree");
  const treeDir = treeAt >= 0 ? args[treeAt + 1] : undefined;
  if (treeAt >= 0 && !treeDir) {
    console.error("public:check: --tree needs a directory (a committed public cut)");
    process.exit(2);
  }

  const root = repoRoot();
  // --tree scans a cut tree (scripts/dev/public-cut.ts): every tracked file in
  // it, no manifest, with the denylist read from this repo.
  const rules = treeDir ? parseManifest("*\n**") : readManifest(root);
  const denylist = loadDenylist(root);
  const detectors = allDetectors(denylist);

  let findings: Finding[];
  let outside: string[] = [];
  let header: string;
  if (range) {
    findings = scanRange(root, range, rules, detectors, notOn === "any" ? true : notOn).filter((f) => !allowed(f));
    header = `range ${range}${notOn ? `, less what ${notOn === "any" ? "any remote" : notOn} holds` : ""}: lines its commits add inside the manifest, and their messages`;
  } else {
    const scan = scanTree(treeDir ?? root, rules, detectors);
    findings = scan.findings.filter((f) => !allowed(f));
    outside = scan.outside;
    header =
      `tree: ${scan.inside.length + scan.outside.length} tracked files, ${scan.inside.length} inside the manifest ` +
      `(${scan.binary.length} binary, not scanned), ${scan.outside.length} outside`;
  }
  const summary = summarise(findings);

  if (json) {
    console.log(JSON.stringify({ header, denylist: denylist.status, summary, outside: groupOutside(outside), findings: full ? findings : undefined }, null, 2));
  } else {
    console.log(`public:check (${strict ? "strict" : "report only"})`);
    console.log(`  ${header}`);
    console.log(`  denylist: ${denylist.status}`);
    if (denylist.missing) {
      console.log(`  WARNING: the denylist is missing, so the denylist layer did not run and "0 findings" proves nothing${strict ? " (strict: failing)" : ""}`);
    }
    if (!range) {
      console.log("\nOutside the manifest (stays private), by folder:");
      for (const g of groupOutside(outside).slice(0, full ? undefined : 15)) console.log(`  ${String(g.files).padStart(5)}  ${g.group}`);
    }
    console.log(`\nFindings inside the manifest: ${findings.length} in ${new Set(findings.map((f) => f.file)).size} file(s)`);
    for (const s of summary) {
      console.log(`  ${s.category} (${s.layer}): ${s.hits} hit(s) in ${s.files} file(s)`);
      for (const p of s.topPaths) console.log(`      ${String(p.hits).padStart(5)}  ${p.path}`);
    }
    if (full) {
      console.log("\nEvery finding:");
      for (const f of findings) console.log(`  ${f.file}:${f.line}  ${f.category}  ${f.match}`);
      if (outside.length) {
        console.log("\nEvery file outside the manifest:");
        for (const f of outside) console.log(`  ${f}`);
      }
    }
  }

  process.exit(exitCode(strict, findings.length, denylist.missing === true));
}

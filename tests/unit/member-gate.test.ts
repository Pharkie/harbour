import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { memberGateAction, memberGateHref, memberGateMessage } from "../../src/lib/member-gate.js";

/**
 * Where a members-only refusal sends somebody.
 *
 * `/sign-in` is the wrong destination for somebody who is already signed in:
 * `sign-in.astro` bounces them to `/account` and drops `next` entirely. Every
 * members-only gate (the newsletter archive, the journal paywall, the
 * members-only document route) sends its refused reader through these
 * functions, so a former member who clicks a members-only PDF is told why
 * rather than landing on their own account page with no explanation.
 */
describe("where a members-only refusal sends somebody", () => {
  // 🛑 THE EXACT STRINGS MATTER. tests/e2e/newsletter-archive.spec.ts
  // asserts these URLs character for character, and the `reason` is
  // what lets the page somebody lands on say why they are there rather than
  // appearing out of nowhere. Change the shape here and that spec goes red,
  // which is the correct outcome, not an annoyance to work around.
  it("sends a VISITOR to sign in, and brings them back", () => {
    expect(memberGateHref(false, "/hermeneutic-circular")).toBe("/sign-in?next=%2Fhermeneutic-circular&reason=members-only");
  });

  // 🛑 THE WHOLE POINT. Not /sign-in — they are signed in, and /sign-in would
  // bounce them to /account, which is the dead end this exists to prevent.
  it("sends a SIGNED-IN non-member to the membership page, not to sign-in", () => {
    const href = memberGateHref(true, "/hermeneutic-circular");
    expect(href).toBe("/membership?reason=members-only");
    expect(href).not.toContain("/sign-in");
  });

  it("escapes the return path rather than concatenating it", () => {
    expect(memberGateHref(false, "/a b?c=1&d=2")).toBe("/sign-in?next=%2Fa%20b%3Fc%3D1%26d%3D2&reason=members-only");
  });
});

describe("what a members-only refusal says", () => {
  it("does not tell somebody already signed in to sign in", () => {
    const said = `${memberGateMessage(true)} ${memberGateAction(true)}`;
    expect(said.toLowerCase()).not.toContain("sign in");
    expect(memberGateMessage(true)).toContain("membership has ended");
    expect(memberGateAction(true)).toBe("Renew membership");
  });

  it("does tell a visitor to sign in", () => {
    expect(memberGateMessage(false)).toContain("Sign in");
    expect(memberGateAction(false)).toBe("Sign in");
  });

  // Neither line may imply the person did something wrong, and neither may run
  // to a paragraph: docs/copy-style.md — if a control needs a sentence under it,
  // fix the control.
  it("keeps both to one short line", () => {
    for (const signedIn of [true, false]) {
      expect(memberGateMessage(signedIn).length).toBeLessThan(60);
      expect(memberGateMessage(signedIn).split(". ").length).toBeLessThanOrEqual(2);
    }
  });
});

// ---------------------------------------------------------------------------
// 🛑 The tests above prove the three functions return the right strings. They
// cannot see whether anything CALLS them. A component that hand-builds
// `/sign-in?next=` drops `reason=members-only`, so a refused reader lands on a
// bare sign-in form with nothing saying why; a landing page that types its own
// refusal line gets the wording wrong for an event or an article.
//
// So these read the source. A chokepoint nothing is obliged to route through is
// a suggestion.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const OWNER = "lib/member-gate.ts";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

/** Comments describe the rule; they are not breaches of it. */
const code = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const FILES = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split(sep).join("/"),
  src: code(readFileSync(p, "utf8")),
}));

describe("member-gate is a chokepoint, not a suggestion", () => {
  it("finds the source tree at all", () => {
    // Fails OPEN otherwise: move `src/` and every check below passes on nothing.
    expect(FILES.length).toBeGreaterThan(100);
    expect(FILES.map((f) => f.rel)).toContain(OWNER);
  });

  // 🛑 NOT "nothing may write /sign-in?next=". Most of the ~35 places that do are
  // plain AUTH gates — nobody is signed in, so sign-in IS the right answer and
  // there is no membership fact to explain. Widening this to all of them would go
  // red on correct code.
  //
  // The invariant is narrower, and is the bug that actually happened: a file that
  // renders a MEMBERS-ONLY refusal must not also invent its own way out, because
  // that hand-build is what drops `reason` and lands somebody nowhere.
  it("no members-only refusal builds its own /sign-in link", () => {
    const speaksOfMembersOnly = /members[-_]only|MEMBERS_ONLY/i;
    const handBuilt = /["'`]\/sign-in\?next=/;
    const offenders = FILES.filter((f) => f.rel !== OWNER && speaksOfMembersOnly.test(f.src) && handBuilt.test(f.src)).map((f) => f.rel);
    expect(offenders, "these refuse a non-member and then invent their own way out — use memberGateHref").toEqual([]);
  });

  // The URL SHAPE, wherever it is written. `member-gate.ts` composes it from
  // MEMBERS_ONLY_REASON; a second file spelling it out as a literal is a copy
  // that will not move when the shape does.
  it("only member-gate.ts spells out the members-only query string", () => {
    const offenders = FILES.filter((f) => f.rel !== OWNER && /reason=members-only/.test(f.src)).map((f) => f.rel);
    expect(offenders, "these hard-code the members-only URL — import it").toEqual([]);
  });

  // 🛑 An export with no caller in `src/` leaves the refusal's WORDS in a
  // tested, documented, unreachable function while pages type their own. An
  // unused export in a chokepoint file is not dead code to be tidied away: it
  // is a decision never wired up.
  it("every member-gate export is actually used", () => {
    const owner = readFileSync(join(SRC, OWNER), "utf8");
    const exports = [...owner.matchAll(/export function (\w+)/g)].map((m) => m[1]!);
    expect(exports.length, "no exports found — this guard is checking nothing").toBeGreaterThan(0);
    const unused = exports.filter((name) => !FILES.some((f) => f.rel !== OWNER && new RegExp(`\\b${name}\\b`).test(f.src)));
    expect(unused, "exported by member-gate.ts and called by nothing — wire it in or delete it").toEqual([]);
  });
});

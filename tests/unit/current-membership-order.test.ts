import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// ONE ORDER PICKS "THE MEMBER'S MEMBERSHIP".
//
// A person can hold several membership rows, and every read that takes one of
// them has to take the same one, or Change tier moves a membership the record
// is not showing. `currentMembershipFirst` (services/membership-check.ts) is
// that order. These greps keep a second one from growing back: the newest row
// by `created_at`, or a hand copy of the shared order.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const OWNER = "services/membership-check.ts";

/**
 * The reads allowed to take the newest row, each with why. Not "their
 * membership": the row a join wrote, which the shared order puts last.
 */
const NEWEST_ROW_ALLOWED: ReadonlyArray<readonly [rel: string, count: number, why: string]> = [
  ["services/stripe-settlement.ts", 1, "activate_membership settles the pending row the join just wrote"],
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

/** Comments out: the reasoning beside a read may name the rule it must not use. */
const codeOf = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

const FILES = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join("/"), code: codeOf(readFileSync(p, "utf8")) }));

const NEWEST_ROW = /desc\(\s*memberships\.createdAt\s*\)/g;
const HAND_COPY = /memberships\.startedAt\}\s*desc nulls last/;

describe("the member's current membership is chosen one way", () => {
  it("the owner exports the order and the id built on it", () => {
    const owner = FILES.find((f) => f.rel === OWNER)!.code;
    expect(owner).toContain("export function currentMembershipFirst");
    expect(owner).toMatch(/export async function currentMembershipId[\s\S]*?\.orderBy\(currentMembershipFirst\(now\)\)/);
  });

  it("no read takes the newest membership row except the ones named here", () => {
    const found = FILES.map((f) => [f.rel, (f.code.match(NEWEST_ROW) ?? []).length] as const).filter(([, n]) => n > 0);
    const allowed = NEWEST_ROW_ALLOWED.map(([rel, n]) => [rel, n] as const);
    expect(
      found,
      "a read ordering memberships by created_at desc is choosing its own row. Use currentMembershipFirst(now) from services/membership-check.ts, or name it in NEWEST_ROW_ALLOWED with the reason",
    ).toEqual(allowed);
  });

  it("nothing outside the owner spells the order out by hand", () => {
    const copies = FILES.filter((f) => f.rel !== OWNER && HAND_COPY.test(f.code)).map((f) => f.rel);
    expect(copies, "import currentMembershipFirst rather than copying it").toEqual([]);
  });
});

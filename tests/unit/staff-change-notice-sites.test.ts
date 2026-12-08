import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { STAFF_CHANGE_ACTIONS } from "../../src/services/staff-change-notice.js";

// A verb the superadmins are emailed about is announced by the audit write
// itself (`recordAudit`). One written inside a transaction with `recordAuditIn`
// announces nothing: its caller calls `announceAudit(id, "<verb>")` after the
// transaction resolves. This reads every file under src/services and src/pages,
// finds each place a watched verb is written, and holds it to that.

const SRC = resolve(__dirname, "../../src");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : /\.(ts|tsx|astro)$/.test(n) ? [p] : [];
  });
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The monitor account's password is written straight to the audit table by a
// deploy script; it would email on every release, so it is left out on purpose.
const WRITES_STRAIGHT_TO_THE_TABLE = ["services/monitor-login.ts"];

describe("staff-change notices and every audit writer", () => {
  const files = [...filesUnder(join(SRC, "services")), ...filesUnder(join(SRC, "pages"))].filter((f) => !f.endsWith("/services/audit.ts") && !WRITES_STRAIGHT_TO_THE_TABLE.some((x) => f.endsWith(x)));

  it("finds the writers it is meant to check", () => {
    const writes = files.flatMap((f) => STAFF_CHANGE_ACTIONS.filter((a) => readFileSync(f, "utf8").includes(`action: "${a}"`)));
    expect(writes.length).toBeGreaterThanOrEqual(STAFF_CHANGE_ACTIONS.length);
  });

  it("each write of a watched verb is by recordAudit, or by recordAuditIn with its own announceAudit for that verb", () => {
    const problems: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      for (const action of STAFF_CHANGE_ACTIONS) {
        const needle = `action: "${action}"`;
        for (let at = src.indexOf(needle); at !== -1; at = src.indexOf(needle, at + 1)) {
          const before = src.slice(0, at);
          const writer = Math.max(before.lastIndexOf("recordAuditIn("), before.lastIndexOf("recordAudit("));
          const where = `${relative(SRC, file)}: ${action}`;
          if (writer === -1) {
            problems.push(`${where} is not written by recordAudit or recordAuditIn`);
          } else if (before.startsWith("recordAuditIn(", writer)) {
            if (!new RegExp(`announceAudit\\([^)]*"${escape(action)}"`).test(src)) problems.push(`${where} is written in a transaction and never announced`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

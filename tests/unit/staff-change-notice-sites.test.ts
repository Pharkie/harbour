import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { STAFF_CHANGE_ACTIONS } from "../../src/services/staff-change-notice.js";

// A verb the superadmins are emailed about, written inside a transaction with
// `recordAuditIn`, is announced by its caller after the transaction resolves
// (`announceAudit`). `recordAuditIn` announces nothing itself, so a call site
// that forgets would be silent: this holds every such site to it.

const SERVICES = resolve(__dirname, "../../src/services");

describe("staff-change notices and transactional audit writes", () => {
  it("every file that writes a watched verb with recordAuditIn also announces it", () => {
    const missing: string[] = [];
    for (const name of readdirSync(SERVICES).filter((n) => n.endsWith(".ts") && n !== "audit.ts")) {
      const src = readFileSync(join(SERVICES, name), "utf8");
      for (const action of STAFF_CHANGE_ACTIONS) {
        const writes = new RegExp(`recordAuditIn\\([^)]*action: "${action.replace(".", "\\.")}"`).test(src);
        if (writes && !src.includes("announceAudit")) missing.push(`${name}: ${action}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

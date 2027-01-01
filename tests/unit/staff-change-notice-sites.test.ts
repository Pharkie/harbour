import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { AUDIT_ACTIONS } from "../../src/lib/audit-actions.js";
import { STAFF_CHANGE_ACTIONS } from "../../src/services/staff-change-notice.js";

// A verb the superadmins are emailed about is announced by the audit write
// itself (`recordAudit`). One written inside a transaction with `recordAuditIn`
// announces nothing: its caller calls `announceAudit(id, "<verb>")` after the
// transaction resolves. This reads every file under src/services and src/pages,
// finds every audit write by the three forms the code uses (a call with a
// literal `action`, a positional helper, a direct insert), and holds each to
// that. A write it cannot classify fails the test, so a new form cannot slip by.

const SRC = resolve(__dirname, "../../src");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : /\.(ts|tsx|astro)$/.test(n) ? [p] : [];
  });
}

/** The text of the call whose "(" is at `open`, brackets balanced. */
function callBody(src: string, open: number): string {
  let depth = 1;
  let i = open + 1;
  while (depth > 0 && i < src.length) {
    const c = src[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    i++;
  }
  return src.slice(open + 1, i - 1);
}

type Write = { file: string; verbs: string[]; inTransaction: boolean; dynamic: boolean };

const WATCHED = new Set<string>(STAFF_CHANGE_ACTIONS);
const files = [...filesUnder(join(SRC, "services")), ...filesUnder(join(SRC, "pages"))].filter((f) => !f.endsWith("/services/audit.ts"));
const rel = (f: string) => relative(SRC, f);

// The monitor account's password is written straight to the audit table by a
// script run by hand, which awaits the notice itself before it exits
// (tests/integration/monitor-login.integration.test.ts).
const DIRECT_INSERTS = new Set(["services/monitor-login.ts"]);

/** Files that write an audit row whose verb is a variable. They write by `recordAudit`
 *  (announced by the write itself) or write verbs that are not watched. */
const DYNAMIC_IN_TRANSACTION = new Map<string, string>([
  ["services/campaigns-schedule.ts", "a campaign's stop or schedule verb, none of them watched"],
  ["services/campaigns-send.ts", "a campaign's stop verb, none of them watched"],
  ["services/notifications.ts", "held payment refund request, no staff access change"],
  ["services/stripe-held-payment-notice.ts", "archived and superseded payment refusals, neither changes staff access"],
  ["services/journal-retire.ts", "a journal retirement verb, none of them watched"],
  ["services/lapse-memberships.ts", "the lapse run's cancel verbs, neither changes staff access"],
  ["services/member-archive.ts", "a reinstatement's verb, neither watched: archiving already took every staff role"],
]);

const writes: Write[] = [];
const unclassified: string[] = [];
const announces = new Map<string, Map<string, number>>(); // file -> verb -> count

for (const file of files) {
  const src = readFileSync(file, "utf8");
  const name = rel(file);
  for (const m of src.matchAll(/\brecordAudit(In)?\(/g)) {
    const body = callBody(src, m.index! + m[0].length - 1);
    const at = /\baction\s*:\s*/.exec(body);
    // The expression after `action:`, to the next top-level comma.
    let expr = "";
    if (at) {
      let depth = 0;
      for (const c of body.slice(at.index + at[0].length)) {
        if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) {
          if (depth === 0) break;
          depth--;
        } else if (c === "," && depth === 0) break;
        expr += c;
      }
    }
    const verbs = [...expr.matchAll(/"([a-z0-9_]+\.[a-z0-9_.]+)"/g)].map((v) => v[1]!);
    const inTransaction = Boolean(m[1]);
    if (verbs.length === 0) {
      // A verb that is a variable: fine by `recordAudit`, which announces it; in a
      // transaction only where the file is named here with its reason.
      if (inTransaction && !DYNAMIC_IN_TRANSACTION.has(name)) unclassified.push(`${name}: a recordAuditIn whose verb is not a literal`);
      writes.push({ file: name, verbs: [], inTransaction, dynamic: true });
    } else writes.push({ file: name, verbs, inTransaction, dynamic: false });
  }
  // A helper that takes the verb positionally: `audit(actor, "verb", …)`.
  for (const m of src.matchAll(/(?<![.\w])audit\(\s*\w+\s*,\s*([^,]+),/g)) {
    const verbs = [...m[1]!.matchAll(/"([a-z0-9_]+\.[a-z0-9_.]+)"/g)].map((v) => v[1]!);
    if (verbs.length > 0) writes.push({ file: name, verbs, inTransaction: false, dynamic: false });
  }
  if (/insert\(auditLog\)/.test(src) && !DIRECT_INSERTS.has(name)) unclassified.push(`${name}: inserts into the audit table directly`);
  for (const m of src.matchAll(/announceAudit\(([^)]*)\)/g)) {
    const per = announces.get(name) ?? new Map<string, number>();
    for (const v of m[1]!.matchAll(/"([a-z0-9_]+\.[a-z0-9_.]+)"/g)) per.set(v[1]!, (per.get(v[1]!) ?? 0) + 1);
    announces.set(name, per);
  }
}

describe("staff-change notices and every audit writer", () => {
  it("classifies every audit write it finds", () => {
    expect(writes.length).toBeGreaterThan(100);
    expect(unclassified).toEqual([]);
  });

  it("each watched verb has at least one writer", () => {
    const written = new Set(writes.flatMap((w) => w.verbs));
    expect(STAFF_CHANGE_ACTIONS.filter((a) => !written.has(a))).toEqual([]);
  });

  it("each write of a watched verb in a transaction has its own announce, after the commit", () => {
    const problems: string[] = [];
    const written = new Map<string, number>(); // `${file}|${verb}` -> writes in a transaction
    for (const w of writes) for (const v of w.verbs) if (WATCHED.has(v) && w.inTransaction) written.set(`${w.file}|${v}`, (written.get(`${w.file}|${v}`) ?? 0) + 1);
    for (const [key, n] of written) {
      const [file, verb] = key.split("|") as [string, string];
      const announced = announces.get(file)?.get(verb) ?? 0;
      if (announced < n) problems.push(`${file}: ${verb} is written in a transaction ${n} time(s) and announced ${announced}`);
    }
    expect(problems).toEqual([]);
  });
});

// Every verb that moves member data out or changes standing access is either on
// the list that emails the superadmins, or named here with the reason it is not.
const NOT_WATCHED: Record<string, string> = {
  "api_key.deleted": "access removed, not given",
  "api_key.paused": "access reduced, not given",
  "api_key.all_paused": "the kill switch: access reduced",
  "api_key.all_resumed": "the kill switch lifted; no key's own permissions changed",
  "api_key.hold_released": "a person ruling on a call a key already made",
  "api_key.hold_refused": "a refusal",
  "api_key.limit_tripped": "a refusal by the guard",
  "api_key.route_refused": "a refusal by the guard",
  "export.segment": "no writer exists yet: watch it when one does",
  "export.journal": "the journal archive: published articles, no member data",
  "export.website": "pages, images and files of the website: no member data",
};

describe("export and API key verbs", () => {
  it("every one is watched or named with the reason it is not", () => {
    const relevant = AUDIT_ACTIONS.filter((a) => a.startsWith("export.") || a.startsWith("api_key."));
    expect(relevant.length).toBeGreaterThan(20);
    expect(relevant.filter((a) => !WATCHED.has(a) && !NOT_WATCHED[a])).toEqual([]);
    // A reason for a verb that is watched, or that does not exist, is a stale one.
    expect(Object.keys(NOT_WATCHED).filter((a) => WATCHED.has(a) || !(AUDIT_ACTIONS as readonly string[]).includes(a))).toEqual([]);
  });
});

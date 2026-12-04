import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { auditBaseline, auditLedger, type JournalEntry } from "../../src/db/migration-ledger.js";
import { MIGRATION_FOLDERS } from "./_migration-folders";

// The comparison the deploy refuses to migrate without
// (scripts/ops/check-migration-ledger.ts) and the one `bun run dev` runs in
// front of the server (scripts/dev/worktree-db.ts). The SSH half cannot run on a
// laptop; this is the half that can.
//
// The fixtures are real `when` values from src/db/migrations/meta/_journal.json
// rather than invented ones: two migrations merged in the opposite order to
// the one they were authored in, and a third that depends on the earlier one.

const entry = (when: number, tag: string): JournalEntry => ({ when, tag });

// Merged and deployed first though authored second.
const UKCP = entry(1787632395974, "20260825T043315_ukcp_registration_number");
// Authored EARLIER and merged after, so its `when` sits below UKCP's.
const ONBOARDING = entry(1787626033118, "20260825T024713_equality_monitoring_and_onboarding");
// The migration that alters a table ONBOARDING creates, so a skipped
// ONBOARDING breaks it.
const WANTS = entry(1787632682954, "20260825T043802_onboarding_wants_listing");

describe("auditLedger", () => {
  it("reports nothing on a database that has applied every entry", () => {
    const entries = [ONBOARDING, UKCP, WANTS];
    const audit = auditLedger(entries, [ONBOARDING.when, UKCP.when, WANTS.when]);
    expect(audit).toMatchObject({ skipped: [], pending: [], unknown: [], ahead: [] });
    expect(audit.highWater).toBe(WANTS.when);
  });

  it("calls everything PENDING on a database with an empty ledger, so a fresh box still deploys", () => {
    const audit = auditLedger([ONBOARDING, UKCP], []);
    expect(audit.highWater).toBeNull();
    expect(audit.skipped).toEqual([]);
    expect(audit.pending.map((e) => e.tag)).toEqual([ONBOARDING.tag, UKCP.tag]);
  });

  it("catches a skipped entry: one below the high-water mark with no ledger row", () => {
    // UKCP applied by an earlier release, ONBOARDING's earlier `when` merged in
    // underneath it, the dependent migration still to come.
    const audit = auditLedger([ONBOARDING, UKCP, WANTS], [UKCP.when]);
    expect(audit.skipped.map((e) => e.tag)).toEqual([ONBOARDING.tag]);
    expect(audit.pending.map((e) => e.tag)).toEqual([WANTS.tag]);
  });

  it("catches it even when the counts agree, which a count alone would miss", () => {
    // One skipped entry and one ledger row belonging to nothing: 3 rows against
    // 3 journal entries. A count check passes this database.
    const strayRow = 1787620000000;
    const audit = auditLedger([ONBOARDING, UKCP, WANTS], [UKCP.when, WANTS.when, strayRow]);
    expect(audit.skipped.map((e) => e.tag)).toEqual([ONBOARDING.tag]);
    expect(audit.unknown).toEqual([strayRow]);
  });

  it("reads postgres.js's bigint strings, which is what the real ledger returns", () => {
    // `select created_at from drizzle.__drizzle_migrations` hands back
    // "1787632395974", not 1787632395974 (confirmed against a real ledger).
    // Compared as strings, every entry looks skipped and every deploy stops.
    const audit = auditLedger([UKCP], [String(UKCP.when)]);
    expect(audit.skipped).toEqual([]);
    expect(audit.pending).toEqual([]);
  });

  it("does not fail a rollback: ledger rows newer than an older checkout's journal are `ahead`", () => {
    // The box redeploys a commit from before WANTS landed. Its journal is
    // shorter than the database, which is correct and must still deploy.
    const audit = auditLedger([ONBOARDING, UKCP], [ONBOARDING.when, UKCP.when, WANTS.when]);
    expect(audit.skipped).toEqual([]);
    expect(audit.unknown).toEqual([]);
    expect(audit.ahead).toEqual([WANTS.when]);
  });

  it("separates a stray row inside the journal's range from one past its end", () => {
    const inside = UKCP.when - 1;
    const past = WANTS.when + 1;
    const audit = auditLedger([ONBOARDING, UKCP, WANTS], [ONBOARDING.when, inside, UKCP.when, WANTS.when, past]);
    expect(audit.unknown).toEqual([inside]);
    expect(audit.ahead).toEqual([past]);
  });

  it("does not depend on the journal arriving sorted", () => {
    const audit = auditLedger([WANTS, ONBOARDING, UKCP], [UKCP.when]);
    expect(audit.skipped.map((e) => e.tag)).toEqual([ONBOARDING.tag]);
    expect(audit.pending.map((e) => e.tag)).toEqual([WANTS.tag]);
  });

  it("names every missing entry, not just the tail after the last applied one", () => {
    // Two branches merging under the mark, with an applied entry between them:
    // slicing the journal at the applied COUNT named the wrong three tags.
    const a = entry(1000, "0001_a");
    const b = entry(2000, "0002_b");
    const c = entry(3000, "0003_c");
    const d = entry(4000, "0004_d");
    const audit = auditLedger([a, b, c, d], [b.when, d.when]);
    expect(audit.skipped.map((e) => e.tag)).toEqual([a.tag, c.tag]);
    expect(audit.pending).toEqual([]);
  });
});

describe.each(MIGRATION_FOLDERS)("the real journal in $name", ({ dir }) => {
  // One side of the assertion is the artefact drizzle itself reads.
  const journal = JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8")) as { entries: JournalEntry[] };

  it("audits clean against a ledger holding all of it — the state a finished deploy is in", () => {
    const audit = auditLedger(
      journal.entries,
      journal.entries.map((e) => String(e.when)),
    );
    expect(audit.skipped).toEqual([]);
    expect(audit.pending).toEqual([]);
    expect(audit.unknown).toEqual([]);
    expect(audit.ahead).toEqual([]);
  });

  it("catches a missing entry at the very start of it, not only near the end", () => {
    // The generic form of the skip, against the journal as it stands plus one
    // migration after it (a tree that starts at the baseline has one entry): the
    // ledger holds everything except the OLDEST entry, which is therefore below
    // the high-water mark and unreachable.
    const last = journal.entries[journal.entries.length - 1]!;
    const entries = [...journal.entries, entry(last.when + 1000, "next_migration")];
    const [oldest, ...rest] = entries;
    const audit = auditLedger(
      entries,
      rest.map((e) => e.when),
    );
    expect(audit.skipped.map((e) => e.tag)).toEqual([oldest!.tag]);
  });
});

describe("auditBaseline", () => {
  const BASE = entry(1796040237440, "20261130T120357_baseline");
  const LATER = entry(1796100000000, "20261201T090000_later");

  it("is inactive on a journal with no baseline (the history, deployed today)", () => {
    expect(auditBaseline([ONBOARDING, UKCP], [UKCP.when])).toEqual({ verdict: "inactive" });
  });

  it("passes a fresh database and one that holds the baseline's when", () => {
    expect(auditBaseline([BASE, LATER], []).verdict).toBe("fresh");
    expect(auditBaseline([BASE, LATER], [UKCP.when, String(BASE.when)]).verdict).toBe("present");
  });

  it("refuses a database whose ledger lacks the baseline's when, giving its high-water mark", () => {
    expect(auditBaseline([BASE, LATER], [UKCP.when])).toEqual({ verdict: "missing", baseline: BASE, highWater: UKCP.when });
  });

  it("does not call history rows below the baseline strangers", () => {
    expect(auditLedger([BASE, LATER], [UKCP.when, BASE.when]).unknown).toEqual([UKCP.when]);
    expect(auditLedger([BASE, LATER], [UKCP.when, BASE.when], BASE.when).unknown).toEqual([]);
  });
});

describe("auditBaseline arms only on the journal's first entry", () => {
  it("ignores a `_baseline` tag further down the journal", () => {
    expect(auditBaseline([entry(1, "a_first"), entry(2, "b_baseline")], [1]).verdict).toBe("inactive");
  });
});

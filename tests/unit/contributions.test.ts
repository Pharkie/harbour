import { describe, expect, it } from "vitest";

import { contributionType } from "../../src/db/schema/billing.js";
import {
  CONTRIBUTION_LABELS,
  CONTRIBUTION_TYPES,
  contributionLabel,
  MONEY_KINDS,
  moneyKindOf,
  netPennies,
} from "../../src/lib/contributions.js";
import { CONTRIBUTION_TYPE_LABELS } from "../../src/lib/reports.js";

// The money vocabulary against the SCHEMA it describes, per the reality-check
// rule: one side of the assertion is the real artefact — `contributionType`, the
// pg enum — rather than a second list typed from the same assumption.
//
// 🛑 A label map typed from memory goes wrong silently: one that carries
// `membership_fee`, which is not a contribution type, and misses
// `subscription`, the commonest one, renders every subscription row on a
// member record as the raw enum value. Nothing fails unless something looks.
describe("the contribution vocabulary matches the schema", () => {
  const schemaTypes = [...contributionType.enumValues].sort();

  it("names exactly the types the enum has — no more, no fewer", () => {
    expect([...CONTRIBUTION_TYPES].sort()).toEqual(schemaTypes);
  });

  it("gives every type a label, and no label a type that does not exist", () => {
    expect(Object.keys(CONTRIBUTION_LABELS).sort()).toEqual(schemaTypes);
    for (const t of schemaTypes) {
      // A label that is just the enum value back again renders, reads as data,
      // and nobody notices.
      expect(contributionLabel(t), `${t} has no human label`).not.toBe(t);
    }
  });

  it("puts every type in exactly one kind of the facet", () => {
    for (const t of schemaTypes) {
      const kind = moneyKindOf(t);
      expect(kind, `${t} falls into no kind, so the facet cannot show it`).not.toBeNull();
      const owners = MONEY_KINDS.filter((k) => (k.types as readonly string[]).includes(t));
      expect(owners.map((k) => k.key), `${t} is claimed by ${owners.length} kinds`).toEqual([kind]);
    }
  });

  it("claims no type the enum does not have", () => {
    expect(MONEY_KINDS.flatMap((k) => [...k.types]).sort()).toEqual(schemaTypes);
  });

  // The report's headings are the plural register over the same enum. They are
  // deliberately different words, but they must cover the same set — a type
  // missing from either is a row somewhere reading as a raw string.
  it("the report's own label map covers the same enum", () => {
    expect(Object.keys(CONTRIBUTION_TYPE_LABELS).sort()).toEqual(schemaTypes);
  });

  it("an unknown type degrades rather than throwing", () => {
    expect(contributionLabel("dogecoin")).toBe("dogecoin");
    expect(moneyKindOf("dogecoin")).toBeNull();
  });
});

// 🛑 Net = settled minus refunded, where settled is `succeeded` OR `refunded`.
// The naive "sum of succeeded" both drops money that WAS taken and ignores money
// given back, and a FULL refund hides the difference, so it can survive
// unnoticed. Every case here is partial.
describe("the money rule, applied to one row", () => {
  const row = (status: string, amountPennies: number, refundedPennies: number | null = null) => ({ status, amountPennies, refundedPennies });

  it("keeps a settled payment whole", () => {
    expect(netPennies(row("Succeeded", 10000))).toBe(10000);
  });

  it("keeps the part of a PARTIAL refund that was not given back", () => {
    expect(netPennies(row("Refunded", 7500, 3000))).toBe(4500);
  });

  it("nets a full refund to nothing", () => {
    expect(netPennies(row("Refunded", 7500, 7500))).toBe(0);
  });

  it("counts a refunded row with no recorded amount at face value", () => {
    // Not an endorsement — it documents what a half-written refund costs. The
    // Sales report answers the same.
    expect(netPennies(row("Refunded", 7500))).toBe(7500);
  });

  it("is worth nothing while pending, and nothing when failed", () => {
    expect(netPennies(row("Pending", 500))).toBe(0);
    expect(netPennies(row("Failed", 500))).toBe(0);
  });

  it("reads the status whichever case it arrives in", () => {
    // The service hands the browser "Succeeded"; the database says "succeeded".
    // The same function serves both, so it must not care.
    expect(netPennies(row("succeeded", 100))).toBe(netPennies(row("Succeeded", 100)));
  });
});

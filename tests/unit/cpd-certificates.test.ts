import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ORG_SHORT_NAME } from "../../src/lib/org.js";
import { formatCertificateNumber, generateCpdCertificate } from "../../src/services/cpd-certificates.js";
import { CPD_ACTIVITY_TYPES, CPD_CATEGORY_LABEL, CPD_CATEGORY_OF_TYPE } from "../../src/lib/cpd.js";

/**
 * Reads the text a PDF actually renders, via poppler's pdftotext.
 *
 * Asserting only that the bytes begin "%PDF-" and run past 1000 passes whether
 * or not a single intended word is on the page: the test and the code agreeing
 * with each other while neither has looked at the artefact, which is what the
 * reality-check rule in CLAUDE.md warns against.
 *
 * Returns null when pdftotext isn't installed, and the tests below skip. That
 * is a real gap on a CI box without poppler — the trade accepted is a test that
 * genuinely verifies locally over one that verifies nothing everywhere.
 */
function pdfText(bytes: Uint8Array): string | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), "cert-"));
    const p = join(dir, "c.pdf");
    writeFileSync(p, bytes);
    return execFileSync("pdftotext", ["-layout", p, "-"], { encoding: "utf8" });
  } catch {
    return null;
  }
}

const hasPdftotext = ((): boolean => {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("generateCpdCertificate", () => {
  it("produces a valid, non-trivial PDF", async () => {
    const pdf = await generateCpdCertificate({ memberName: "Jane Smith", eventName: "Existential Supervision", eventDate: "5 July 2026", hours: 2 });
    expect(pdf.length).toBeGreaterThan(1000);
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
  });

  it("doesn't choke on a very long event name or fractional hours", async () => {
    const pdf = await generateCpdCertificate({
      memberName: "Dr Alexandra Wetherby-Montgomery",
      eventName: "Difficult Conversations: Power, Care, and Existentialism — A Full-Day Symposium on the Future of the Field",
      eventDate: "7 November 2026",
      hours: 1.5,
    });
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
  });

  describe.skipIf(!hasPdftotext)("what the page actually says", () => {
    it("prints the certificate number and the advisory category", async () => {
      const pdf = await generateCpdCertificate({
        memberName: "Jane Smith",
        eventName: "Existential Supervision in Practice",
        eventDate: "5 July 2026",
        hours: 2,
        cpdCategory: "A2",
        certificateNumber: formatCertificateNumber(2026, 7),
        issuedOn: new Date("2026-08-07T10:00:00Z"),
      });
      const text = pdfText(pdf) ?? "";
      expect(text).toContain(`${ORG_SHORT_NAME}/2026/0007`);
      // "Suggested" is load-bearing (design Rev B §21): the Society is advising,
      // and a certificate that appears to categorise on the member's behalf makes
      // a claim it is not in a position to make. If a tidy-up ever drops the
      // word, this fails.
      expect(text).toContain("Suggested category A2 · conferences & seminars");
      expect(text).toContain("Jane Smith");
      expect(text).toContain("2 hours");
      // A member keeps this page, and em-dash-prose.test.ts reads no PDF: the
      // certificate's own wording is held to the rule here (docs/copy-style.md).
      expect(text).not.toContain("—");
    });

    it("omits the category line entirely when the event is not CPD-applicable", async () => {
      const pdf = await generateCpdCertificate({ memberName: "Jane Smith", eventName: "Reading Group", eventDate: "5 July 2026", hours: 2 });
      const text = pdfText(pdf) ?? "";
      expect(text).not.toContain("Suggested category");
      // And nothing is silently defaulted to A2 in its place.
      expect(text).not.toContain("A2");
    });

    it("collapses to the issue date when no number could be allocated", async () => {
      const pdf = await generateCpdCertificate({ memberName: "Jane Smith", eventName: "Reading Group", eventDate: "5 July 2026", hours: 2, issuedOn: new Date("2026-08-07T10:00:00Z") });
      const text = pdfText(pdf) ?? "";
      expect(text).toContain("7 August 2026");
      expect(text).not.toContain(`${ORG_SHORT_NAME}/`);
    });
  });
});

describe("certificate number format", () => {
  it("pads to four digits", () => {
    expect(formatCertificateNumber(2026, 1)).toBe(`${ORG_SHORT_NAME}/2026/0001`);
    expect(formatCertificateNumber(2026, 7)).toBe(`${ORG_SHORT_NAME}/2026/0007`);
    expect(formatCertificateNumber(2026, 1234)).toBe(`${ORG_SHORT_NAME}/2026/1234`);
  });

  it("widens rather than wrapping past 9999", () => {
    expect(formatCertificateNumber(2026, 10000)).toBe(`${ORG_SHORT_NAME}/2026/10000`);
  });
});

describe("CPD_CATEGORY_OF_TYPE", () => {
  // Derived from CPD_ACTIVITY_TYPES — the list the event editor's picker is
  // built from — rather than from a hand-written table, so this cannot pass by
  // agreeing with a copy of the same assumption.
  it("maps every activity type to its printed category", () => {
    for (const a of CPD_ACTIVITY_TYPES) {
      expect(CPD_CATEGORY_OF_TYPE(a.type)).toBe(`${a.category}${a.type}`);
    }
  });

  it("covers types 1-8 and nothing else", () => {
    expect(CPD_ACTIVITY_TYPES.map((a) => a.type)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const t of [0, 9, -1, 1.5]) expect(CPD_CATEGORY_OF_TYPE(t)).toBeNull();
    expect(CPD_CATEGORY_OF_TYPE(null)).toBeNull();
    expect(CPD_CATEGORY_OF_TYPE(undefined)).toBeNull();
  });

  it("has a print label for every category it can return", () => {
    for (const a of CPD_ACTIVITY_TYPES) {
      const cat = CPD_CATEGORY_OF_TYPE(a.type);
      expect(cat).not.toBeNull();
      expect(CPD_CATEGORY_LABEL[cat!]).toBeTruthy();
    }
  });
});

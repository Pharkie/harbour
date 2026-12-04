import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ORG_SHORT_NAME } from "../../src/lib/org.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/** The text a PDF really renders, via poppler. Skips where poppler isn't installed. */
const hasPdftotext = ((): boolean => {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
function pdfText(bytes: Uint8Array): string {
  const p = join(mkdtempSync(join(tmpdir(), "cert-")), "c.pdf");
  writeFileSync(p, bytes);
  return execFileSync("pdftotext", ["-layout", p, "-"], { encoding: "utf8" });
}

// Allocating Society/YYYY/NNNN certificate numbers (design Rev B §17, migration 0117).
//
// THE TEST THAT MATTERS IS THE STABILITY ONE. The certificate PDF is generated
// on demand and never stored, so the obvious implementation — take the next
// value off a counter when rendering — gives the same person a different number
// on every download. That looks completely fine in a screenshot and in any test
// that only generates one certificate, and it makes the number useless for the
// single job §17 gives it: being quotable in an enquiry.

describe.skipIf(!hasDb)("CPD certificate numbers (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/cpd-certificates.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eventId: string;
  let otherEventId: string;
  let memberId: string;
  let otherMemberId: string;

  const mkEvent = async (slug: string, title: string) => {
    const [e] = await db
      .insert(schema.events)
      .values({ slug, title, startsAt: new Date("2026-07-05T10:00:00Z"), cpdHours: 2, cpdActivityType: 2 })
      .returning({ id: schema.events.id });
    return e!.id;
  };
  const mkMember = async (email: string) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "A", lastName: "Member" })
      .returning({ id: schema.members.id });
    return m!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/cpd-certificates.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    eventId = await mkEvent("supervision-2026", "Existential Supervision in Practice");
    otherEventId = await mkEvent("symposium-2026", "Annual Symposium");
    memberId = await mkMember("member@example.org");
    otherMemberId = await mkMember("other@example.org");
  });

  it("gives the SAME number every time for the same person and event", async () => {
    const now = new Date("2026-08-07T10:00:00Z");
    const first = await svc.certificateNumberFor(eventId, memberId, now);
    expect(first).toBe(`${ORG_SHORT_NAME}/2026/0001`);

    // Downloaded again later — a different day, and after other certificates
    // have been issued in between. The number must not move.
    await svc.certificateNumberFor(otherEventId, otherMemberId, now);
    const again = await svc.certificateNumberFor(eventId, memberId, new Date("2026-09-01T10:00:00Z"));
    expect(again).toBe(first);
  });

  it("is sequential within the year, across events and members", async () => {
    const now = new Date("2026-08-07T10:00:00Z");
    expect(await svc.certificateNumberFor(eventId, memberId, now)).toBe(`${ORG_SHORT_NAME}/2026/0001`);
    expect(await svc.certificateNumberFor(eventId, otherMemberId, now)).toBe(`${ORG_SHORT_NAME}/2026/0002`);
    expect(await svc.certificateNumberFor(otherEventId, memberId, now)).toBe(`${ORG_SHORT_NAME}/2026/0003`);
  });

  it("takes the year from the ISSUE date, not the event date", async () => {
    // Both events start in July 2026 (see mkEvent). A certificate generated in
    // 2027 for one of them is a 2027 document — it is made today, and the number
    // identifies the document.
    const n = await svc.certificateNumberFor(eventId, memberId, new Date("2027-03-01T12:00:00Z"));
    expect(n).toBe(`${ORG_SHORT_NAME}/2027/0001`);
  });

  it("survives concurrent allocation without collisions", async () => {
    // The unique index on (year, seq) is what makes this safe; the service
    // retries the loser. Ten at once, all distinct, all present.
    const now = new Date("2026-08-07T10:00:00Z");
    const members = await Promise.all(Array.from({ length: 10 }, (_, i) => mkMember(`bulk${i}@example.org`)));
    const numbers = await Promise.all(members.map((m) => svc.certificateNumberFor(eventId, m, now)));

    expect(numbers.every((n) => n !== null)).toBe(true);
    expect(new Set(numbers).size).toBe(10);
    const seqs = numbers.map((n) => Number(n!.split("/")[2])).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  // The end-to-end one: not "does the allocator work" but "does the PDF a person
  // actually downloads have the number and category printed on it". Everything
  // above could pass while the service forgot to pass either field through.
  it.skipIf(!hasPdftotext)("puts the number and category on the PDF the member downloads", async () => {
    // Their own place: the booker's seat is the one carrying their address.
    await db.insert(schema.eventTickets).values({ eventId, memberId, attendeeEmail: "member@example.org", attended: true, attendedAt: new Date("2026-07-06T10:00:00Z") });

    const pdf = await svc.getOwnCertFile({ id: memberId, role: "member" }, eventId, new Date("2026-08-07T10:00:00Z"));
    expect(pdf).not.toBeNull();

    const text = pdfText(pdf!);
    expect(text).toContain(`${ORG_SHORT_NAME}/2026/0001`);
    // cpdActivityType 2 on the fixture event → A2. Derived by the service from
    // the event's own setting, not passed in by this test.
    expect(text).toContain("Suggested category A2 · conferences & seminars");

    // And the admin looking at the same certificate sees the SAME number —
    // keyed by (event, member), not by who asked.
    const adminPdf = await svc.getCertFile({ id: memberId, role: "superadmin" }, eventId, memberId);
    expect(pdfText(adminPdf!)).toContain(`${ORG_SHORT_NAME}/2026/0001`);
  });

  it("refuses a malformed id rather than allocating", async () => {
    expect(await svc.certificateNumberFor("not-a-uuid", memberId)).toBeNull();
    expect(await svc.certificateNumberFor(eventId, "not-a-uuid")).toBeNull();
    const rows = await db.select().from(schema.cpdCertificateNumbers);
    expect(rows).toHaveLength(0);
  });
});

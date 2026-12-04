import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch first.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-five-year-officer-"));

const hasDb = await testDbAvailable();

// The five-year re-accreditation, the officer's side (docs/ukcp-reaccreditation.md,
// PR 6): the reflection downloaded as one file, and the UKCP register filtered
// to the five-year re-accreditations approved in a round. The clock is put at
// 15 Jul 2027, as in ukcp-five-year.integration.test.ts: a registrant first
// registered on 1 Jun 2008 re-accredits in 2027.
describe.skipIf(!hasDb)("the five-year re-accreditation, the officer's side (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let reports: typeof import("../../src/services/reports.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let route: { GET: (ctx: unknown) => Promise<Response> };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    reports = await import("../../src/services/reports.js");
    schema = await import("../../src/db/schema/index.js");
    route = (await import("../../src/pages/api/accreditation/reflection/[id].ts")) as typeof route;
  });
  beforeEach(async () => {
    await resetDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-07-15T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => resetDb());

  let n = 0;
  async function registrant(lastName: string, firstRegistered: string | null, round: "june" | "october" = "june") {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `officer-side${n}@example.org`, firstName: "Iris", lastName, ukcpRegistered: true, ukcpFirstRegistered: firstRegistered, ukcpRound: round })
      .returning({ id: schema.members.id });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `officer-side-tier-${n}`, name: "Full member", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }
  async function staff(role: string) {
    n += 1;
    const [o] = await db.insert(schema.members).values({ email: `staff${n}@example.org`, firstName: "Rita", lastName: "Officer" }).returning({ id: schema.members.id });
    return { id: o!.id, role } as never;
  }
  const download = (actor: unknown, id: string) => route.GET({ params: { id }, locals: { actor } });

  it("downloads the typed reflection as a PDF made from it, to the officer and the member, and to no one else", async () => {
    const member = await registrant("Murdoch", "2008-06-01");
    const view = await svc.startOwnAccreditation(member, 2027);
    expect(view?.kind).toBe("five_year");
    // No reflection yet: nothing to download.
    expect(view?.fiveYear?.reflection.url).toBeNull();
    expect((await download(await staff("registration_officer"), view!.id)).status).toBe(404);

    const text = "Five years of practice.\n\nWhat changed was how I listen.\tOnline, and in the room.";
    await svc.updateOwnAccreditation(member, view!.id, { insuranceCoversOnline: true, reflection: text });
    const officer = await staff("registration_officer");
    const seen = await svc.getSubmissionForMemberYear(officer, member.id, 2027);
    expect(seen?.fiveYear?.reflection).toMatchObject({ words: 15, file: null, url: `/api/accreditation/reflection/${view!.id}` });

    const res = await download(officer, view!.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="Iris Murdoch reflection 2027.pdf"`);
    const made = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    expect(made.getPageCount()).toBe(1);
    expect(made.getTitle()).toBe("Iris Murdoch: personal reflection");

    // The member's own, too: the route is theirs as the insurance certificate's is.
    expect((await download(member, view!.id)).status).toBe(200);
    // Another member, and staff who do not read the UKCP file, get nothing.
    const other = await registrant("Beauvoir", "2010-06-01");
    expect((await download(other, view!.id)).status).toBe(404);
    expect((await download(await staff("registration_admin"), view!.id)).status).toBe(404);
    expect((await download(null, view!.id)).status).toBe(404);
    expect((await download(officer, "not-a-uuid")).status).toBe(404);
  });

  it("downloads the uploaded reflection as the member sent it, under its own name", async () => {
    const member = await registrant("Sartre", "2008-06-01");
    const view = await svc.startOwnAccreditation(member, 2027);
    const bytes = new TextEncoder().encode("%PDF-1.4\n% Ma réflexion\n");
    expect(await svc.uploadOwnReflection(member, view!.id, bytes, "application/pdf", "Réflexion personnelle.pdf")).toEqual({ ok: true });

    const officer = await staff("registration_officer");
    const seen = await svc.getSubmissionForMemberYear(officer, member.id, 2027);
    expect(seen?.fiveYear?.reflection).toMatchObject({ text: null, file: { name: "Réflexion personnelle.pdf", mime: "application/pdf" }, url: `/api/accreditation/reflection/${view!.id}` });

    const res = await download(officer, view!.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    // An ASCII name for old clients, the real one for the rest.
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="Reflexion personnelle.pdf"; filename*=UTF-8''R%C3%A9flexion%20personnelle.pdf`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("has no reflection on an annual renewal", async () => {
    const member = await registrant("Laing", "2008-06-01");
    const annual = await svc.startOwnAccreditation(member, 2028);
    expect(annual?.kind).toBe("annual");
    expect(annual?.fiveYear).toBeNull();
    // A reflection left on an annual row is never served as one.
    await db.update(schema.accreditationSubmissions).set({ reflection: "Not asked for." }).where(eq(schema.accreditationSubmissions.id, annual!.id));
    expect((await download(await staff("registration_officer"), annual!.id)).status).toBe(404);
  });

  it("filters the UKCP register to the five-year re-accreditations approved in a round", async () => {
    const june = await registrant("Arendt", "2008-06-01");
    const october = await registrant("Buber", "2011-10-03", "october");
    const pending = await registrant("Camus", "2008-06-01");
    const annualOnly = await registrant("Dostoevsky", "2015-06-01");
    const sub = (memberId: string, year: number, round: "june" | "october", kind: "annual" | "five_year", status: "submitted" | "approved") =>
      db.insert(schema.accreditationSubmissions).values({ memberId, year, round, kind, status, feeAmountPennies: kind === "five_year" ? 7000 : 5500 });
    await sub(june.id, 2027, "june", "five_year", "approved");
    await sub(october.id, 2026, "october", "five_year", "approved");
    // Submitted, not yet approved; and an approved annual renewal: neither is on the list.
    await sub(pending.id, 2027, "june", "five_year", "submitted");
    await sub(annualOnly.id, 2027, "june", "annual", "approved");
    const officer = await staff("registration_officer");

    // Unfiltered: every registrant, and one option per round with an approval in it, latest first.
    const all = await reports.runReport(officer, "ukcp-register");
    expect(all.rows.map((r) => r.cells[0])).toEqual(["Iris Arendt", "Iris Buber", "Iris Camus", "Iris Dostoevsky"]);
    expect(all.facets).toEqual([
      {
        key: "approved",
        label: "Five-year approved",
        options: [
          { value: "june-2027", label: "June 2027 round", count: 1, selected: false },
          { value: "october-2026", label: "October 2026 round", count: 1, selected: false },
        ],
      },
    ]);
    expect(all.caption).toBeUndefined();
    expect(all.stats?.[0]).toMatchObject({ label: "Registrants", value: 4 });

    // One round: its approvals alone, counted, and the round named on the table.
    const one = await reports.runReport(officer, "ukcp-register", { approvedIn: ["june-2027"] });
    expect(one.rows.map((r) => r.cells[0])).toEqual(["Iris Arendt"]);
    expect(one.rows[0]!.drill).toEqual({ to: "member", params: { id: june.id } });
    expect(one.stats).toEqual([{ label: "Five-year approved", value: 1, kind: "number" }]);
    expect(one.caption).toBe("Five-year re-accreditations approved in the June 2027 round");
    expect(one.facets?.[0]!.options.map((o) => o.selected)).toEqual([true, false]);

    // Two rounds: both.
    const two = await reports.runReport(officer, "ukcp-register", { approvedIn: ["october-2026", "june-2027"] });
    expect(two.rows.map((r) => r.cells[0])).toEqual(["Iris Arendt", "Iris Buber"]);
    expect(two.caption).toBe("Five-year re-accreditations approved in the June 2027 and October 2026 rounds");

    // A round nothing was approved in (a stale bookmark) filters nothing.
    const stale = await reports.runReport(officer, "ukcp-register", { approvedIn: ["june-2022"] });
    expect(stale.rows).toHaveLength(4);
    expect(stale.caption).toBeUndefined();
  });

  it("shows the registration alone while the UKCP renewals switch hides renewals", async () => {
    const june = await registrant("Arendt", "2008-06-01");
    await registrant("Buber", "2011-10-03", "october");
    await db.insert(schema.accreditationSubmissions).values({ memberId: june.id, year: 2027, round: "june", kind: "five_year", status: "approved", feeAmountPennies: 7000 });
    const officer = await staff("registration_officer");
    const labels = (t: Awaited<ReturnType<typeof reports.runReport>>) => t.columns.map((c) => c.label);

    const on = await reports.runReport(officer, "ukcp-register");
    expect(labels(on)).toContain("Latest renewal");
    expect(labels(on)).toContain("Status");

    for (const mode of ["off", "testers"] as const) {
      await db.update(schema.appSettings).set({ ukcpRenewals: mode, ukcpRenewalsTesters: "[]" });
      const hidden = await reports.runReport(officer, "ukcp-register", { approvedIn: ["june-2027"] });
      expect(labels(hidden), mode).toEqual(["Member", "UKCP number", "UKCP round", "First registered", "Last five-year", "Next five-year"]);
      expect(hidden.rows.every((r) => r.cells.length === 6), mode).toBe(true);
      // The five-year approvals filter is renewal data too: gone, and a bookmarked one filters nothing.
      expect(hidden.facets, mode).toBeUndefined();
      expect(hidden.rows, mode).toHaveLength(2);
      const listed = (await reports.visibleReports(officer)).find((r) => r.key === "ukcp-register");
      expect(listed?.summary, mode).not.toMatch(/renewal/);
    }
  });

  it("reads the round off the report's query string", async () => {
    const june = await registrant("Heidegger", "2008-06-01");
    await registrant("Husserl", "2008-06-01");
    await db.insert(schema.accreditationSubmissions).values({ memberId: june.id, year: 2027, kind: "five_year", status: "approved", feeAmountPennies: 7000 });
    const api = (await import("../../src/pages/api/reports/[key].ts")) as { GET: (ctx: unknown) => Promise<Response> };
    const res = await api.GET({ params: { key: "ukcp-register" }, locals: { actor: await staff("registration_officer") }, url: new URL("http://localhost/api/reports/ukcp-register?f.approved=june-2027"), request: new Request("http://localhost/api/reports/ukcp-register?f.approved=june-2027") });
    const { table } = (await res.json()) as { table: { rows: { cells: unknown[] }[] } };
    expect(table.rows.map((r) => r.cells[0])).toEqual(["Iris Heidegger"]);
  });
});

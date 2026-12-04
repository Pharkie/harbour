import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { NEWSLETTER } from "../../src/lib/modules.js";

const NEWSLETTER_FILE = NEWSLETTER.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

// THE NEWSLETTER POSTAL LIST. A file that goes to a mailing house, so
// what matters is what a reader of the FILE gets: only active members, only a
// name and an address, those who cannot be posted to at the end, and an
// Activity line saying who took it.

const hasDb = await testDbAvailable();

const DAY = 86_400_000;

describe.skipIf(!hasDb)("the newsletter postal list (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let postal: typeof import("../../src/services/postal-list.js");
  let reports: typeof import("../../src/services/reports.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let route: { POST: (ctx: unknown) => Promise<Response> };
  const secretary = { id: "00000000-0000-0000-0000-0000000000aa", role: "registration_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    postal = await import("../../src/services/postal-list.js");
    reports = await import("../../src/services/reports.js");
    schema = await import("../../src/db/schema/index.js");
    route = (await import("../../src/pages/api/reports/postal-list.ts")) as typeof route;
  });
  beforeEach(async () => {
    await resetDb();
    // The audit line's actor is a foreign key to members, and recordAudit
    // swallows its own errors, so without a real row the trail would be empty.
    await db.insert(schema.members).values({ id: secretary.id, email: "office@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  type Person = {
    email: string;
    fullName: string;
    firstName: string;
    lastName: string;
    address?: string;
    addressLine2?: string;
    town?: string;
    postcode?: string;
    country?: string;
    placedCountry?: string;
    phone?: string;
  };
  const tier = async () => (await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000 }).returning())[0]!;
  const person = async (p: Person, memberships: { status: "active" | "lapsed" | "cancelled" | "pending"; currentPeriodEnd?: Date; cancelAt?: Date }[], tierId: string) => {
    const [m] = await db.insert(schema.members).values(p).returning();
    for (const ms of memberships) await db.insert(schema.memberships).values({ memberId: m!.id, tierId, ...ms });
    return m!;
  };

  /** Five people: three the list must carry, two it must not. */
  const seed = async () => {
    const t = await tier();
    await person(
      { email: "ruth@example.org", fullName: "Ruth Abbott", firstName: "Ruth", lastName: "Abbott", address: "4 Mill Lane", addressLine2: "Flat 2", town: "Lewes", postcode: "SW1A 2AA", country: "United Kingdom", phone: "01632 960000" },
      [{ status: "active" }],
      t.id,
    );
    // A title lives in the name, and a paid-through cancellation is a member.
    await person(
      { email: "ada@example.org", fullName: "Dr Ada Nkemelu", firstName: "Ada", lastName: "Nkemelu", address: "Rue des Lilas 12", town: "Lyon", country: "France" },
      [{ status: "cancelled", cancelAt: new Date(Date.now() + 30 * DAY) }],
      t.id,
    );
    // Active, but nothing to post to: last, with blank address cells.
    await person({ email: "bea@example.org", fullName: "Bea Carter", firstName: "Bea", lastName: "Carter" }, [{ status: "active" }], t.id);
    // Not active: a lapsed member and a join whose first payment never landed.
    await person({ email: "lena@example.org", fullName: "Lena Prior", firstName: "Lena", lastName: "Prior", address: "1 High St", town: "Bath" }, [{ status: "lapsed" }], t.id);
    await person({ email: "pat@example.org", fullName: "Pat Pending", firstName: "Pat", lastName: "Pending", address: "2 High St", town: "Bath" }, [{ status: "pending" }], t.id);
  };

  const lines = (csv: string) => csv.split("\n");

  it("carries a name and a postal address, and nothing else", async () => {
    await seed();
    const out = await postal.exportPostalList(secretary);
    const [header, ...rows] = lines(out.csv);
    expect(header).toBe("Name,Address line 1,Address line 2,Town,Postcode,Country");
    for (const row of rows) expect(row.split(",")).toHaveLength(6);
    expect(out.csv).not.toContain("@example.org");
    expect(out.csv).not.toContain("01273");
    expect(out.filename).toMatch(new RegExp(`^${NEWSLETTER_FILE}-postal-list-\\d{4}-\\d{2}-\\d{2}\\.csv$`));
  });

  it("lists every active member once, and nobody else", async () => {
    await seed();
    const out = await postal.exportPostalList(secretary);
    const names = lines(out.csv).slice(1).map((r) => r.split(",")[0]);
    expect(names).toEqual(["Ruth Abbott", "Dr Ada Nkemelu", "Bea Carter"]);
    expect(out.count).toBe(3);
  });

  it("counts what the Membership breakdown's Active members figure counts", async () => {
    await seed();
    const superadmin = { id: secretary.id, role: "superadmin" as const };
    const table = await reports.runReport(superadmin, "membership-breakdown");
    const active = table.stats?.find((s) => s.label === "Active members")?.value;
    expect(active).toBe(3);
    expect((await postal.exportPostalList(secretary)).count).toBe(active);
  });

  it("is one row a person, however many live memberships they hold", async () => {
    const t = await tier();
    // An active row beside a cancelled one still paid through: both live.
    await person(
      { email: "two@example.org", fullName: "Sam Twice", firstName: "Sam", lastName: "Twice", address: "9 Long Row", town: "York" },
      [{ status: "active" }, { status: "cancelled", cancelAt: new Date(Date.now() + 30 * DAY) }],
      t.id,
    );
    const out = await postal.exportPostalList(secretary);
    expect(out.count).toBe(1);
  });

  it("puts the members with an address first in surname order, and those without last", async () => {
    await seed();
    const rows = lines((await postal.exportPostalList(secretary)).csv).slice(1);
    // Abbott before Nkemelu: surname order, the title ignored.
    expect(rows[0]).toBe("Ruth Abbott,4 Mill Lane,Flat 2,Lewes,SW1A 2AA,United Kingdom");
    expect(rows[1]).toBe("Dr Ada Nkemelu,Rue des Lilas 12,,Lyon,,France");
    expect(rows[2]).toBe("Bea Carter,,,,,");
  });

  it("names the country the address placed them in", async () => {
    const t = await tier();
    await person(
      { email: "clare@example.org", fullName: "Niamh Walsh", firstName: "Niamh", lastName: "Walsh", address: "Main Street", town: "Ennis", country: "United Kingdom", placedCountry: "Ireland" },
      [{ status: "active" }],
      t.id,
    );
    const rows = lines((await postal.exportPostalList(secretary)).csv).slice(1);
    expect(rows[0]!.split(",").at(-1)).toBe("Ireland");
  });

  it("neutralises a formula, so a name cannot run in Excel", async () => {
    const t = await tier();
    await person({ email: "f@example.org", fullName: "=HYPERLINK(\"http://x\")", firstName: "F", lastName: "F", address: "+1 Road" }, [{ status: "active" }], t.id);
    const row = lines((await postal.exportPostalList(secretary)).csv)[1]!;
    expect(row.startsWith(`"'=HYPERLINK`)).toBe(true);
    expect(row).toContain(",'+1 Road,");
  });

  it("writes one Activity line, with the counts", async () => {
    await seed();
    await postal.exportPostalList(secretary);
    const entries = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.postal_list"));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.actorId).toBe(secretary.id);
    expect(entries[0]!.detail).toMatchObject({ rows: 3, withoutAddress: 1 });
  });

  it("is refused to every role but its three", async () => {
    await seed();
    for (const role of ["registration_officer", "treasurer", "events_admin", "conference_organiser", "emails_admin", "journal_admin", "website_editor", "member"] as const) {
      await expect(postal.exportPostalList({ id: secretary.id, role }), role).rejects.toThrow();
    }
    await expect(postal.exportPostalList(null)).rejects.toThrow();
    // A refusal files no export.
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.postal_list"))).toHaveLength(0);
  });

  // The role that holds this file and nothing else. The record, History and
  // the People list are refused it role by role from the table
  // (person-record-access, people-list-access); here, what is on and off its
  // Reports page, and the doors a role with no People might still find.
  describe("the newsletter editor", () => {
    const editor = { id: secretary.id, role: "circular_editor" as const };

    it("downloads the list, and the Activity line names them", async () => {
      await seed();
      const out = await postal.exportPostalList(editor);
      expect(lines(out.csv).slice(1).map((r) => r.split(",")[0])).toEqual(["Ruth Abbott", "Dr Ada Nkemelu", "Bea Carter"]);
      const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.postal_list"));
      expect(entry!.actorId).toBe(secretary.id);
    });

    it("opens no other report, and its Reports page lists the postal list alone", async () => {
      await seed();
      const { REPORT_KEYS } = await import("../../src/lib/reports.js");
      for (const key of REPORT_KEYS) await expect(reports.runReport(editor, key), key).rejects.toMatchObject({ code: "forbidden" });
      expect((await reports.visibleReports(editor))).toEqual([]);
      expect(reports.visibleExternalReports(editor)).toEqual([]);
      expect(reports.visibleDownloads(editor).map((d) => d.key)).toEqual(["postal-list"]);
      expect(await reports.reportsOverview(editor)).toEqual({});
      expect(await reports.externalReportsOverview(editor)).toEqual({});
    });

    it("finds nobody: no People list, no lookup, no money", async () => {
      await seed();
      const members = await import("../../src/services/members.js");
      const lookup = await import("../../src/services/people-lookup.js");
      const donations = await import("../../src/services/donations.js");
      await expect(members.listMembers(editor)).rejects.toMatchObject({ code: "forbidden" });
      await expect(lookup.lookupPeople(editor, "Abbott")).rejects.toMatchObject({ code: "forbidden" });
      await expect(donations.listContributions(editor)).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  describe("the route", () => {
    const post = async (actor: unknown) => {
      const url = new URL("http://localhost/api/reports/postal-list");
      return route.POST({ locals: { actor }, params: {}, url, request: new Request(url, { method: "POST" }) });
    };

    it("returns the file to the Membership secretary", async () => {
      await seed();
      const res = await post(secretary);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(res.headers.get("content-disposition")).toMatch(new RegExp(`^attachment; filename="${NEWSLETTER_FILE}-postal-list-\\d{4}-\\d{2}-\\d{2}\\.csv"$`));
      expect((await res.text()).split("\n")[0]).toBe("Name,Address line 1,Address line 2,Town,Postcode,Country");
    });

    it("returns the file to the newsletter editor", async () => {
      await seed();
      const res = await post({ id: secretary.id, role: "circular_editor" });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Ruth Abbott,4 Mill Lane");
    });

    it("refuses the Treasurer with a 403 and no file", async () => {
      await seed();
      const res = await post({ id: secretary.id, role: "treasurer" });
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("Ruth Abbott");
    });
  });
});

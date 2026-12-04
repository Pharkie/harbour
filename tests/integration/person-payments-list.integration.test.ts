import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * ONE PERSON'S PAYMENTS, FOR A ROLE THAT READS THEM ON THE RECORD.
 *
 * The Membership secretary reads a person's payments and donations on their
 * record but holds no `donations` section. The record's "All payments →" and
 * "All donations →" give her that person's rows and each of their payments,
 * read only; the whole list, and a guest's payment that is only on it, stay
 * the section's.
 */
describe.skipIf(!hasDb)("one person's payments (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/donations.js");
  let route: typeof import("../../src/pages/api/donations.js");

  const actor = (role: string) => ({ id: "00000000-0000-4000-8000-0000000005ec", role }) as never;
  let ada: string;
  let ben: string;
  let adaPayment: string;
  let guestGift: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/donations.js");
    route = await import("../../src/pages/api/donations.js");
    await resetDb();
    const people = await db
      .insert(schema.members)
      .values([
        { email: "ada.okafor@example.org", firstName: "Ada", lastName: "Okafor" },
        { email: "ben.harrow@example.org", firstName: "Ben", lastName: "Harrow" },
      ])
      .returning({ id: schema.members.id });
    [ada, ben] = people.map((p) => p.id) as [string, string];
    const rows = await db
      .insert(schema.contributions)
      .values([
        { memberId: ada, type: "subscription", amountPennies: 5000, status: "succeeded" },
        { memberId: ada, type: "donation", amountPennies: 2500, status: "succeeded", metadata: { fund: "general" } },
        { memberId: ben, type: "subscription", amountPennies: 5000, status: "succeeded" },
        { memberId: null, type: "donation", amountPennies: 1500, status: "succeeded", metadata: { donorName: "M. Hollis" } },
      ])
      .returning({ id: schema.contributions.id });
    adaPayment = rows[0]!.id;
    guestGift = rows[3]!.id;
  });
  afterAll(async () => resetDb());

  const get = async (role: string, query = ""): Promise<{ status: number; ids: (string | null)[] }> => {
    const url = new URL(`http://localhost/api/donations${query}`);
    const res = await route.GET({ url, request: new Request(url), locals: { actor: actor(role) } } as never);
    const body = (await res.json()) as { contributions?: { memberId: string | null }[] };
    return { status: res.status, ids: (body.contributions ?? []).map((c) => c.memberId) };
  };

  it("gives the Membership secretary one person's rows, and only theirs", async () => {
    expect((await svc.listContributionsForPerson(actor("registration_admin"), ada)).map((r) => r.memberId)).toEqual([ada, ada]);
    expect(await get("registration_admin", `?member=${ada}`)).toEqual({ status: 200, ids: [ada, ada] });
  });

  it("opens each of that person's payments for her", async () => {
    expect((await svc.getContribution(actor("registration_admin"), adaPayment))?.memberId).toBe(ada);
  });

  it("keeps the whole list, and a guest's payment, the section's", async () => {
    await expect(svc.listContributions(actor("registration_admin"))).rejects.toMatchObject({ code: "forbidden" });
    expect((await get("registration_admin")).status).toBe(403);
    await expect(svc.getContribution(actor("registration_admin"), guestGift)).rejects.toMatchObject({ code: "forbidden" });
    expect((await svc.getContribution(actor("treasurer"), guestGift))?.donor).toBe("M. Hollis");
  });

  it("refuses a role that does not read a person's money", async () => {
    await expect(svc.listContributionsForPerson(actor("events_admin"), ada)).rejects.toMatchObject({ code: "forbidden" });
    expect((await get("emails_admin", `?member=${ada}`)).status).toBe(403);
  });
});

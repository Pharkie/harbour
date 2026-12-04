import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { submittableRegistrationYear } from "../../src/lib/registration-cycle.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The two refusals on a member's own UKCP renewal, at the service that is the
// authority for both: only a registrant who is a member starts one, and only a
// complete one is submitted. The browser walks the completed renewal
// (account-accreditation.spec.ts).
describe.skipIf(!hasDb)("the UKCP renewal's own gates (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const year = submittableRegistrationYear("june");
  const URLS = { successUrl: "https://example.org/paid", cancelUrl: "https://example.org/back" };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  async function person(email: string, opts: { registrant: boolean; member: boolean }) {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "Reg", lastName: "Istrant", ukcpRegistered: opts.registrant })
      .returning({ id: schema.members.id });
    if (opts.member) {
      const [tier] = await db
        .insert(schema.membershipTiers)
        .values({ slug: `tier-${email.split("@")[0]}`, name: "Full member", pricePennies: 12000, billingInterval: "year" })
        .returning({ id: schema.membershipTiers.id });
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    }
    return { id: m!.id, role: "member" as const };
  }

  it("starts a renewal for a registrant who is a member, and for nobody else", async () => {
    expect(await svc.startOwnAccreditation(await person("both@example.org", { registrant: true, member: true }), year)).not.toBeNull();
    expect(await svc.startOwnAccreditation(await person("member@example.org", { registrant: false, member: true }), year), "not a registrant").toBeNull();
    expect(await svc.startOwnAccreditation(await person("lapsed@example.org", { registrant: true, member: false }), year), "not a member").toBeNull();
    const rows = await db.select({ memberId: schema.accreditationSubmissions.memberId }).from(schema.accreditationSubmissions);
    expect(rows, "a refused start writes no submission").toHaveLength(1);
  });

  it("refuses to submit an incomplete renewal, says what is missing, and leaves it a draft", async () => {
    const actor = await person("both@example.org", { registrant: true, member: true });
    const view = await svc.startOwnAccreditation(actor, year);
    const res = await svc.submitOwnAccreditation(actor, view!.id, URLS);
    expect(res).toMatchObject({ ok: false });
    expect(res && "missing" in res ? res.missing.join("\n") : "").toMatch(/insurance/i);
    expect((await svc.getOwnAccreditation(actor, year))?.status).toBe("draft");
  });

  it("refuses a year under UKCP's floor of client and supervision hours, counting all four figures", async () => {
    const actor = await person("both@example.org", { registrant: true, member: true });
    const view = await svc.startOwnAccreditation(actor, year);
    const hoursRefusal = async () => {
      const res = await svc.submitOwnAccreditation(actor, view!.id, URLS);
      return (res && "missing" in res ? res.missing : []).find((m) => m.startsWith("Client and supervision hours"));
    };

    await svc.updateOwnAccreditation(actor, view!.id, { privateClientHours: 30, institutionalClientHours: 8 });
    expect(await hoursRefusal(), "38 is under the floor").toBe(`Client and supervision hours (at least ${svc.CLIENT_SUPERVISION_HOURS_FLOOR})`);

    // Supervision provided and peer or group supervision make up the rest.
    await svc.updateOwnAccreditation(actor, view!.id, { privateSupervisionProvidedHours: 7, privateSupervisionPeerHours: 5 });
    expect(await hoursRefusal(), "50 client and supervision hours is enough to submit").toBeUndefined();
    expect((await svc.getOwnAccreditation(actor, year))?.status).toBe("draft");
  });
});

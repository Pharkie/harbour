import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import fixture from "../../src/db/fixtures/members.json";
import { outwardCode, POSTCODE_RE } from "../../src/lib/work-locations.js";
import { stubGeocoders, unstubbedCalls } from "./geocode-stub.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 A MEMBER WHOSE POSTCODE IS A DISTRICT CAN STILL SAVE THEIR ACCOUNT DETAILS.
//
// Most postcodes the Society holds are outward codes, because that is what the
// WordPress import wrote. updateOwnProfile must accept one: refusing it would
// answer "That postcode doesn't look right" for a value the form itself put in
// the box, on a field the member had not touched, with no way through but to
// delete the postcode or invent a full one.
//
// The input here is taken from src/db/fixtures/members.json rather than typed out
// — the same fixture the dev seed loads, and outward-only in the same way prod is.
// If it ever stops having that shape the first assertion says so, rather than the
// suite quietly proving something about data nobody has.
describe.skipIf(!hasDb)("saving account details with the postcodes we actually hold (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  // Saving a postcode geocodes it. No live calls: the districts below are real
  // ones and would otherwise hit api.postcodes.io on every run — see geocode-stub.ts.
  let restoreFetch: (() => void) | null = null;

  const actorFor = (id: string) => ({ id, role: "member" as const });

  const member = async (values: Record<string, unknown>) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: `m${Math.floor(performance.now() * 1000)}@example.org`, firstName: "A", lastName: "Member", ...values })
      .returning({ id: schema.members.id });
    return m!.id;
  };

  const storedPostcode = async (id: string) => {
    const [m] = await db.select({ postcode: schema.members.postcode }).from(schema.members).where(eq(schema.members.id, id));
    return m!.postcode;
  };

  beforeAll(async () => {
    restoreFetch = stubGeocoders();
    db = await getTestDb();
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    restoreFetch?.();
    await resetDb();
  });
  beforeEach(async () => resetDb());

  // The guard on the guard: green tests do not prove the socket is gone.
  it("makes NO live network calls", () => {
    expect(unstubbedCalls, `these went to the real internet:\n${unstubbedCalls.join("\n")}`).toEqual([]);
  });

  // The real values, and the reason the rest of this file exists.
  const real = [...new Set((fixture as { postcode: string }[]).map((m) => (m.postcode ?? "").trim()).filter(Boolean))];
  const realOutwardOnly = real.filter((p) => !POSTCODE_RE.test(p));

  it("the postcodes on the record are districts, not full postcodes", () => {
    expect(real.length).toBeGreaterThan(0);
    // Not "some are": the shape is uniform, on prod and in the fixture alike.
    expect(realOutwardOnly).toHaveLength(real.length);
  });

  it("re-saving the district already in the field is accepted, not refused", async () => {
    for (const pc of realOutwardOnly.slice(0, 5)) {
      const id = await member({ postcode: pc, town: "London" });
      // Exactly what the form posts when a member edits their phone number and
      // presses Save: the postcode input round-trips its own prefilled value.
      const result = await account.updateOwnProfile(actorFor(id), { postcode: pc, phone: "020 7946 0000" });
      expect(result, `postcode ${pc} was refused`).toMatchObject({ ok: true });
      expect(await storedPostcode(id)).toBe(pc.toUpperCase());
    }
  });

  it("a full postcode saves, and only its district is ever published", async () => {
    const id = await member({ postcode: realOutwardOnly[0], town: "London" });
    // The field holds the whole postcode.
    expect(await account.updateOwnProfile(actorFor(id), { postcode: "ec1a 1bb" })).toMatchObject({ ok: true });
    expect(await storedPostcode(id)).toBe("EC1A 1BB");
    // What the directory shows for it — the district, never the doorstep.
    expect(outwardCode(await storedPostcode(id))).toBe("EC1A");
  });

  it("still refuses something that is not a postcode at all", async () => {
    const id = await member({ postcode: realOutwardOnly[0], town: "London" });
    expect(await account.updateOwnProfile(actorFor(id), { postcode: "not a postcode" })).toMatchObject({
      ok: false,
      reason: "invalid_postcode",
    });
    // Refused means unchanged, not blanked.
    expect(await storedPostcode(id)).toBe(realOutwardOnly[0]);
  });

  it("clearing it is still allowed — a member outside the UK has no postcode to give", async () => {
    const id = await member({ postcode: realOutwardOnly[0], town: "Athens", country: "Greece" });
    expect(await account.updateOwnProfile(actorFor(id), { postcode: "" })).toMatchObject({ ok: true });
    expect(await storedPostcode(id)).toBeNull();
  });

  // 🛑 /account/details applies the required-details rule (lib/required-details.ts)
  // that the wizard applies, so a member cannot empty the address that places
  // them in Find a therapist. Judged only on the fields the submitted form
  // carries: two forms post to this route, and "Your name" carries no address.
  describe("the details route's required fields", () => {
    const post = async (id: string, fields: Record<string, string>): Promise<string> => {
      const route = await import("../../src/pages/api/account/details.js");
      const body = new FormData();
      for (const [k, v] of Object.entries(fields)) body.set(k, v);
      const res = (await route.POST({
        request: new Request("http://localhost/api/account/details", { method: "POST", body }),
        locals: { actor: actorFor(id) },
        redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any)) as Response;
      return res.headers.get("location") ?? "";
    };

    it("refuses a save that would empty the address, naming the blank fields, and changes nothing", async () => {
      const id = await member({ address: "14 Hollin Row", postcode: "KX4 7HR", town: "London", country: "United Kingdom" });
      const where = await post(id, { phone: "", address: "", addressLine2: "", postcode: "", town: "", country: "" });
      expect(where).toContain("error=details_required");
      expect(where).toContain("missing=address,town,country");
      const [m] = await db
        .select({ address: schema.members.address, town: schema.members.town, postcode: schema.members.postcode })
        .from(schema.members)
        .where(eq(schema.members.id, id));
      expect(m).toEqual({ address: "14 Hollin Row", town: "London", postcode: "KX4 7HR" });
    });

    it("saves the name form without judging it on the address it does not carry", async () => {
      const id = await member({ town: "", postcode: null });
      expect(await post(id, { name: "Ada Member", pronouns: "" })).toContain("saved=1");
    });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { stubGeocoders, unstubbedCalls } from "./geocode-stub.js";

const hasDb = await testDbAvailable();

// /api/members/[id]/work-locations: the ROUTES the admin's "Where they see
// clients" panel calls, not the service beneath them. A field the service
// stores can still be lost by a route that never forwards it, which is how
// staff could not set access before.
describe.skipIf(!hasDb)("staff address routes carry access (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let collection: typeof import("../../src/pages/api/members/[id]/work-locations.js");
  let one: typeof import("../../src/pages/api/members/[id]/work-locations/[locationId].js");
  let svc: typeof import("../../src/services/work-locations.js");
  let eq: typeof import("drizzle-orm").eq;
  let memberId: string;
  let staff: { id: string; role: "superadmin" };

  let restoreFetch: (() => void) | null = null;

  /** A minimal Astro APIContext; jsonRoute only passes it through. */
  const call = (
    handler: (ctx: never) => Response | Promise<Response>,
    opts: { method: string; params: Record<string, string>; body?: unknown; actor?: unknown },
  ) =>
    handler({
      request: new Request("http://localhost/api", {
        method: opts.method,
        headers: { "content-type": "application/json" },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }),
      params: opts.params,
      locals: { actor: opts.actor ?? staff },
    } as never);

  const audits = async () =>
    db
      .select({ action: schema.auditLog.action, subjectId: schema.auditLog.subjectId, detail: schema.auditLog.detail, actorId: schema.auditLog.actorId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.subjectId, memberId));

  beforeAll(async () => {
    restoreFetch = stubGeocoders();
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    collection = await import("../../src/pages/api/members/[id]/work-locations.js");
    one = await import("../../src/pages/api/members/[id]/work-locations/[locationId].js");
    svc = await import("../../src/services/work-locations.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    restoreFetch?.();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    const [m] = await db
      .insert(schema.members)
      .values({ email: "therapist@example.org", firstName: "Tess", lastName: "Rapist", postcode: "N5 1AA", settings: ["In person"] })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    const [s] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "Olive", lastName: "Office" })
      .returning({ id: schema.members.id });
    staff = { id: s!.id, role: "superadmin" };
  });

  it("makes NO live network calls", () => {
    expect(unstubbedCalls, `these went to the real internet:\n${unstubbedCalls.join("\n")}`).toEqual([]);
  });

  it("adds a work address with its access ticks, keeping only the eight options", async () => {
    const res = await call(collection.POST, {
      method: "POST",
      params: { id: memberId },
      body: { label: "Soho practice", postcode: "EC1A 1BB", accessFeatures: ["Step-free entrance", "Online only", 7] },
    });
    expect(res.status).toBe(200);
    const [place] = await svc.listWorkLocations(memberId);
    expect(place!.accessFeatures).toEqual(["Step-free entrance"]);
  });

  it("edits a work address's access, and leaves it alone when the body carries none", async () => {
    const { id } = (await (
      await call(collection.POST, { method: "POST", params: { id: memberId }, body: { postcode: "EC1A 1BB", accessFeatures: ["Hearing loop"] } })
    ).json()) as { id: string };

    const ticked = await call(one.PATCH, {
      method: "PATCH",
      params: { id: memberId, locationId: id },
      body: { label: "Soho", accessFeatures: ["Lift to the room", "Hearing loop"] },
    });
    expect(ticked.status).toBe(200);
    // The canonical order, whatever order the boxes were pressed in.
    expect((await svc.listWorkLocations(memberId))[0]!.accessFeatures).toEqual(["Lift to the room", "Hearing loop"]);

    // A text edit from a card that does not ask must not clear the answer.
    await call(one.PATCH, { method: "PATCH", params: { id: memberId, locationId: id }, body: { label: "Soho rooms" } });
    const [place] = await svc.listWorkLocations(memberId);
    expect(place!.label).toBe("Soho rooms");
    expect(place!.accessFeatures).toEqual(["Lift to the room", "Hearing loop"]);

    // An empty list is an answer: none of these.
    await call(one.PATCH, { method: "PATCH", params: { id: memberId, locationId: id }, body: { accessFeatures: [] } });
    expect((await svc.listWorkLocations(memberId))[0]!.accessFeatures).toEqual([]);
  });

  it("sets the home address's access without touching whether it is published", async () => {
    await db.update(schema.members).set({ directoryUseHomeAddress: true }).where(eq(schema.members.id, memberId));
    const res = await call(collection.PATCH, {
      method: "PATCH",
      params: { id: memberId },
      body: { homeAccessFeatures: ["Ground-floor room", "Parking on site"] },
    });
    expect(res.status).toBe(200);
    const placement = await svc.directoryPlacement(memberId);
    expect(placement.homeAccessFeatures).toEqual(["Ground-floor room", "Parking on site"]);
    // 🛑 The useHome PATCH reads a missing `useHome` as "no". An access-only
    // body must not take that path and unpublish the address.
    expect(placement.useHome).toBe(true);
  });

  it("returns both answers to the panel", async () => {
    await call(collection.PATCH, { method: "PATCH", params: { id: memberId }, body: { homeAccessFeatures: ["Accessible WC"] } });
    await call(collection.POST, { method: "POST", params: { id: memberId }, body: { postcode: "EC1A 1BB", accessFeatures: ["Hearing loop"] } });
    const body = (await (await call(collection.GET, { method: "GET", params: { id: memberId } })).json()) as {
      homeAccessFeatures: string[];
      locations: { accessFeatures: string[] }[];
    };
    expect(body.homeAccessFeatures).toEqual(["Accessible WC"]);
    expect(body.locations.map((l) => l.accessFeatures)).toEqual([["Hearing loop"]]);
  });

  it("refuses a member setting somebody else's access", async () => {
    const [nosy] = await db.insert(schema.members).values({ email: "nosy@example.org", firstName: "Nosy", lastName: "Person" }).returning({ id: schema.members.id });
    const res = await call(collection.PATCH, {
      method: "PATCH",
      params: { id: memberId },
      body: { homeAccessFeatures: ["Step-free entrance"] },
      actor: { id: nosy!.id, role: "member" },
    });
    expect(res.status).toBe(403);
    expect((await svc.directoryPlacement(memberId)).homeAccessFeatures).toEqual([]);
  });

  it("audits each staff write as a profile edit, naming the field and not its value", async () => {
    await call(collection.PATCH, { method: "PATCH", params: { id: memberId }, body: { homeAccessFeatures: ["Hearing loop"] } });
    const { id } = (await (
      await call(collection.POST, { method: "POST", params: { id: memberId }, body: { postcode: "EC1A 1BB", accessFeatures: ["Hearing loop"] } })
    ).json()) as { id: string };
    await call(one.PATCH, { method: "PATCH", params: { id: memberId, locationId: id }, body: { accessFeatures: ["Accessible WC"] } });

    const rows = await audits();
    expect(rows.map((r) => r.action)).toEqual(["member.profile_updated", "member.profile_updated", "member.profile_updated"]);
    expect(rows.map((r) => (r.detail as { fields: string[] }).fields.join()).sort()).toEqual(["homeAccessFeatures", "workLocations", "workLocations"]);
    expect(rows.every((r) => r.actorId === staff.id)).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Hearing loop|Accessible WC/);
  });

  it("writes no audit entry for a refused write", async () => {
    const res = await call(collection.POST, { method: "POST", params: { id: memberId }, body: { postcode: "not a postcode", accessFeatures: ["Hearing loop"] } });
    expect(res.status).toBe(400);
    expect(await audits()).toEqual([]);
  });
});

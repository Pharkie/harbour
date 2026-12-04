import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { stubGeocoders, unstubbedCalls } from "./geocode-stub.js";

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("work locations + the directory invariant (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/work-locations.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let svcLib: typeof import("../../src/lib/work-locations.js");
  let eq: typeof import("drizzle-orm").eq;
  let memberId: string;
  let actor: { id: string; role: "member" };

  // No live geocoding (geocode-stub.ts): the stub replies with captured real
  // responses, so the parsers still run in full.
  let restoreFetch: (() => void) | null = null;

  beforeAll(async () => {
    restoreFetch = stubGeocoders();
    db = await getTestDb();
    svc = await import("../../src/services/work-locations.js");
    schema = await import("../../src/db/schema/index.js");
    svcLib = await import("../../src/lib/work-locations.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    restoreFetch?.();
    await resetDb();
  });

  // The guard on the guard. Passing tests do not prove the socket is gone — if a
  // geocoder URL changed, the stub would stop matching, the call would fall
  // through to the real fetch, and everything here would still be green while
  // quietly hammering OpenStreetMap again.
  it("makes NO live network calls", () => {
    expect(unstubbedCalls, `these went to the real internet:\n${unstubbedCalls.join("\n")}`).toEqual([]);
  });
  // A FIXED id: the directory places each address at a spot inside its square
  // chosen by the record's id (`publishedPoint` in services/directory.ts), so a
  // random id moves the published home point on every run. About 1 id in 30
  // lands it within 0.05 miles of the stored point, which the listing rounds to
  // a distance of 0. This one sits 0.11 miles away.
  const THERAPIST_ID = "00000000-0000-4000-8000-000000000002";
  beforeEach(async () => {
    await resetDb();
    const [m] = await db
      .insert(schema.members)
      .values({ id: THERAPIST_ID, email: "therapist@example.org", firstName: "Tess", lastName: "Rapist", postcode: "N5 1AA", directoryOptIn: true, directoryUseHomeAddress: true })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    // A listed therapist is a CURRENT member: the public directory requires an
    // active membership as well as the opt-in (`listedInDirectory` in
    // services/directory.ts).
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "active" });
    actor = { id: memberId, role: "member" };
  });

  it("defaults to publishing the member's own address, so nobody vanishes at cut-over", async () => {
    const p = await svc.directoryPlacement(memberId);
    expect(p).toMatchObject({ optedIn: true, useHome: true, hasHomeLocation: true, workLocationCount: 0 });
  });

  it("adds practice addresses, up to the cap", async () => {
    for (let i = 0; i < svc.MAX_WORK_LOCATIONS; i++) {
      const r = await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA", label: `Room ${i}` });
      expect(r.ok).toBe(true);
    }
    const over = await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA" });
    expect(over).toMatchObject({ ok: false, reason: "too_many" });
    expect(await svc.listWorkLocations(memberId)).toHaveLength(svc.MAX_WORK_LOCATIONS);
  });

  it("rejects a postcode that isn't one, rather than storing junk to geocode later", async () => {
    expect(await svc.addWorkLocation(actor, memberId, { postcode: "not a postcode" })).toMatchObject({ ok: false, reason: "invalid_postcode" });
    expect(await svc.listWorkLocations(memberId)).toHaveLength(0);
  });

  /**
   * 🛑 `isPlaceable` IS A POSTCODE **OR** A TOWN (lib/work-locations.ts), so a
   * non-UK postcode beside a good town places by the town.
   */
  describe("an international practice address", () => {
    it("🛑 saves when the postcode is not UK-shaped but the town is good", async () => {
      const r = await svc.addWorkLocation(actor, memberId, { label: "Berlin rooms", addressLine: "Torstrasse 1", town: "Berlin", postcode: "10115" });
      expect(r).toMatchObject({ ok: true });
      const [place] = await svc.listWorkLocations(memberId);
      expect(place?.town).toBe("Berlin");
      // The foreign postcode is DROPPED rather than stored: the column is what
      // `outwardCode` publishes and what postcodes.io is asked, both UK-only.
      expect(place?.postcode).toBeNull();
    });
  });

  it("lets a member stop publishing home once they have a practice address", async () => {
    await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA" });
    expect(await svc.setUseHomeAddress(actor, memberId, false)).toMatchObject({ ok: true });
    expect(await svc.directoryPlacement(memberId)).toMatchObject({ useHome: false, workLocationCount: 1 });
  });

  it("REFUSES to leave a listed member with nowhere to be", async () => {
    // Switching home off with no practice address would list them unfindably.
    const r = await svc.setUseHomeAddress(actor, memberId, false);
    expect(r).toMatchObject({ ok: false, reason: "would_unlist" });
    expect(r.ok === false && r.message).toMatch(/practice location/);
    // And unchanged, not half-applied.
    expect((await svc.directoryPlacement(memberId)).useHome).toBe(true);
  });

  it("REFUSES to remove the last practice address of someone not publishing home", async () => {
    const added = await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA" });
    await svc.setUseHomeAddress(actor, memberId, false);
    const id = added.ok ? added.id : "";
    const r = await svc.removeWorkLocation(actor, id);
    expect(r).toMatchObject({ ok: false, reason: "would_unlist" });
    expect(await svc.listWorkLocations(memberId)).toHaveLength(1);
  });

  it("allows the same removal once they are not listed", async () => {
    const added = await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA" });
    await svc.setUseHomeAddress(actor, memberId, false);
    await db.update(schema.members).set({ directoryOptIn: false }).where(eq(schema.members.id, memberId));
    expect(await svc.removeWorkLocation(actor, added.ok ? added.id : "")).toMatchObject({ ok: true });
  });

  // 🛑 Publishing their own address is never refused, even for a listed member
  // whose own address has nothing to place them by (an office-emptied migrated
  // record): the checkbox rides every press on /account/profile, so a refusal
  // here would stop every button on the page from saving anything.
  it("lets a listed member with no placeable address of their own still publish it", async () => {
    await db.update(schema.members).set({ postcode: null, town: null }).where(eq(schema.members.id, memberId));
    expect(await svc.setUseHomeAddress(actor, memberId, true)).toMatchObject({ ok: true, placeable: false });
  });

  it("tells the profile page why the opt-in cannot be switched on", async () => {
    await db.update(schema.members).set({ directoryOptIn: false, postcode: null }).where(eq(schema.members.id, memberId));
    // Both halves of the address rule are named: "add your postcode" is advice
    // an international member cannot take.
    expect(await svc.reasonCannotListInDirectory(memberId)).toMatch(/postcode or town/);
    await svc.addWorkLocation(actor, memberId, { postcode: "SW1A 1AA" });
    expect(await svc.reasonCannotListInDirectory(memberId)).toBeNull();
  });

  // The payoff: what the PUBLIC directory does with all this. The member above has
  // no coordinates (the seeded postcode was never geocoded here), so these set them
  // directly — the point under test is which addresses the directory uses, not
  // whether postcodes.io answered.
  it("places a member at their practice address when they don't publish their own", async () => {
    const directory = await import("../../src/services/directory.js");
    await db.update(schema.members).set({ latitude: 50.8231, longitude: -0.1372 }).where(eq(schema.members.id, memberId)); // Brighton
    const added = await svc.addWorkLocation(actor, memberId, { postcode: "W6 9YE", label: "Hammersmith practice" });
    await db
      .update(schema.memberWorkLocations)
      .set({ latitude: 51.4927, longitude: -0.2229 }) // Hammersmith
      .where(eq(schema.memberWorkLocations.id, added.ok ? added.id : ""));

    // Both published: two places, home first. Neither is the postcode's own
    // point: each sits at its record's fixed spot inside the address's ~250 m
    // square (docs/find-a-therapist-spec.md 5.1).
    const both = (await directory.listDirectory({})).entries.find((e) => e.id === memberId);
    expect(both?.places).toHaveLength(2);
    const cell = (p: { lat: number; lng: number }) => `${Math.round(p.lat / 0.0025)},${Math.round(p.lng / 0.004)}`;
    expect(both?.places?.[0]).toMatchObject({ isHome: true, label: null });
    expect(cell(both!.places![0]!)).toBe(cell({ lat: 50.8231, lng: -0.1372 }));
    expect(both?.places?.[0]).not.toMatchObject({ lat: 50.8231, lng: -0.1372 });
    expect(cell(both!.places![1]!)).toBe(cell({ lat: 51.4927, lng: -0.2229 }));
    expect(both).not.toHaveProperty("postcode");
    // A search from their exact home point cannot measure its way back to it.
    const fromHome = (await directory.listDirectory({ near: { lat: 50.8231, lng: -0.1372 }, radiusMiles: 5 })).entries.find((e) => e.id === memberId);
    expect(fromHome?.distanceMiles).toBeGreaterThan(0);

    // Their own address unpublished: only the practice remains, and the point the
    // directory shows them at moves with it.
    await svc.setUseHomeAddress(actor, memberId, false);
    const practiceOnly = (await directory.listDirectory({})).entries.find((e) => e.id === memberId);
    expect(practiceOnly?.places).toHaveLength(1);
    expect(practiceOnly?.places?.[0]).toMatchObject({ isHome: false, label: "Hammersmith practice" });
    expect(cell({ lat: practiceOnly!.lat!, lng: practiceOnly!.lng! })).toBe(cell({ lat: 51.4927, lng: -0.2229 }));
    expect(practiceOnly).not.toHaveProperty("postcode");

    // A search where they practise finds them; where they live no longer does.
    expect((await directory.listDirectory({ near: { lat: 51.4927, lng: -0.2229 }, radiusMiles: 5 })).entries.some((e) => e.id === memberId)).toBe(true);
    expect((await directory.listDirectory({ near: { lat: 50.8231, lng: -0.1372 }, radiusMiles: 5 })).entries.some((e) => e.id === memberId)).toBe(false);
  });

  it("won't let one member edit another's addresses", async () => {
    const [other] = await db.insert(schema.members).values({ email: "other@example.org", firstName: "Other", lastName: "Person" }).returning({ id: schema.members.id });
    await expect(svc.addWorkLocation({ id: other!.id, role: "member" }, memberId, { postcode: "SW1A 1AA" })).rejects.toThrow(/only change your own/i);
  });

  it("lets People staff edit on a member's behalf", async () => {
    const r = await svc.addWorkLocation({ id: "00000000-0000-0000-0000-000000000001", role: "superadmin" }, memberId, { postcode: "SW1A 1AA" });
    expect(r.ok).toBe(true);
  });

  // The home address's access answers go through the SAME guard as everything
  // else here — it is a public claim about somebody's door, and the endpoint
  // that writes it takes the member from the session, so this is the check that
  // proves the service does not trust the caller either.
  it("won't let one member set another's home access", async () => {
    const [other] = await db.insert(schema.members).values({ email: "nosy@example.org", firstName: "Nosy", lastName: "Person" }).returning({ id: schema.members.id });
    await expect(svc.setHomeAccessFeatures({ id: other!.id, role: "member" }, memberId, ["Step-free entrance"])).rejects.toThrow(/only change your own/i);
    expect((await svc.directoryPlacement(memberId)).homeAccessFeatures).toEqual([]);
  });

  // 🛑 THE ANSWER OUTLIVES THE DECISION TO PUBLISH. Unpublishing the home
  // address takes it off the listing (proved in directory-fields), but must not
  // erase it: a member who unpublishes and changes their mind should not be
  // asked the whole question again, and `updateWorkLocation`'s "an absent field
  // is not an empty answer" rule is the same rule seen from the other side.
  it("keeps home access answers through an unpublish and republish", async () => {
    await svc.setHomeAccessFeatures(actor, memberId, ["Hearing loop"]);
    // Something else to place them by, so unpublishing home is allowed at all.
    await svc.addWorkLocation(actor, memberId, { label: "Soho practice", postcode: "EC1A 1BB" });

    await svc.setUseHomeAddress(actor, memberId, false);
    expect((await svc.directoryPlacement(memberId)).homeAccessFeatures).toEqual(["Hearing loop"]);
    await svc.setUseHomeAddress(actor, memberId, true);
    expect((await svc.directoryPlacement(memberId)).homeAccessFeatures).toEqual(["Hearing loop"]);
  });

  // A practice address outside the UK has no UK postcode to give.
  describe("an address outside the UK", () => {
    it("refuses an address with neither postcode nor town, and says which to fill", async () => {
      const r = await svc.addWorkLocation(actor, memberId, { label: "Nowhere" });
      expect(r).toEqual({ ok: false, reason: "no_place" });
      expect(await svc.listWorkLocations(memberId)).toHaveLength(0);
    });

    it("will not let an edit strip an address of everything that places it", async () => {
      const added = await svc.addWorkLocation(actor, memberId, { postcode: "N5 1AA" });
      expect(added.ok).toBe(true);
      const id = (added as { ok: true; id: string }).id;

      // Clearing the postcode on an address that has no town leaves nothing —
      // it would still be listed, and still place the member nowhere.
      expect(await svc.updateWorkLocation(actor, id, { postcode: "" })).toEqual({ ok: false, reason: "no_place" });

      // The same edit is fine once a town is supplied in the SAME patch.
      expect(await svc.updateWorkLocation(actor, id, { postcode: "", town: "Aversa, IT" })).toEqual({ ok: true, memberId });
      const [saved] = await svc.listWorkLocations(memberId);
      expect(saved).toMatchObject({ postcode: null, town: "Aversa, IT" });
    });
  });

  // A member outside the UK is listable, mappable and findable with no UK
  // postcode anywhere on their record.
  it("lists an international member with no postcode at all", async () => {
    const [intl] = await db
      .insert(schema.members)
      .values({
        email: "athens@example.org",
        firstName: "Nikos",
        lastName: "Papadakis",
        town: "Athens",
        country: "Greece",
        postcode: null,
        directoryOptIn: true,
        directoryUseHomeAddress: true,
      })
      .returning({ id: schema.members.id });
    const id = intl!.id;

    // Their home address counts as somewhere to be, on the town alone.
    const p = await svc.directoryPlacement(id);
    expect(p.hasHomeLocation, "a town is an address").toBe(true);
    expect(svcLib.canListInDirectory(p)).toBe(true);
    expect(svcLib.directoryBlockReason(p)).toBeNull();
  });

});

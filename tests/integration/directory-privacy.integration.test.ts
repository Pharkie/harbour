import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 THE DIRECTORY PUBLISHES WHAT THE MEMBER CHOSE TO PUBLISH, AND NO MORE.
//
// 1. A member who does not publish their own address has not published the town
//    it is in: every surface the list and the profile feed (row, map data,
//    search text, meta description, generated bio) gets their practice town.
// 2. A photo is public while its owner is LISTED (the directory's own rule), not
//    while the opt-in switch happens to be on: a lapsed member keeps the switch.
describe.skipIf(!hasDb)("the directory publishes only what the member chose (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let dir: typeof import("../../src/services/directory.js");
  let svc: typeof import("../../src/services/members.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    dir = await import("../../src/services/directory.js");
    svc = await import("../../src/services/members.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  const person = async (last: string, status: "active" | "lapsed" | null, member: Record<string, unknown> = {}) => {
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `${last.toLowerCase()}@example.org`,
        firstName: "Dana",
        lastName: last,
        slug: last.toLowerCase(),
        directoryOptIn: true,
        town: "Homesby",
        postcode: "BS1 4DK",
        country: "United Kingdom",
        latitude: 51.4545,
        longitude: -2.5879,
        avatarPath: `members/${last}/avatar.jpg`,
        ...member,
      })
      .returning({ id: schema.members.id });
    if (status) await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status });
    return m!.id;
  };

  it("🛑 shows no home town for a member who does not publish their own address, in the list or the profile, and shows their practice town", async () => {
    // Their own address is in Ireland; the practice is in London.
    const id = await person("Private", "active", { directoryUseHomeAddress: false, country: "Ireland", postcode: null });
    await db.insert(schema.memberWorkLocations).values({ memberId: id, label: "Clapham practice", town: "Clapham", postcode: "SW4 7AA", latitude: 51.4622, longitude: -0.138 });

    const { entries } = await dir.listDirectory();
    const entry = entries.find((e) => e.id === id)!;
    expect(entry.town).toBe("Clapham");
    expect(entry.country, "the country follows the same rule").toBe("United Kingdom");
    expect(JSON.stringify(entries), "list data").not.toContain("Homesby");
    expect(JSON.stringify(entries), "list data").not.toContain("Ireland");

    const profile = (await dir.getDirectoryProfile("private"))!;
    expect(profile.town).toBe("Clapham");
    expect(profile.country).toBe("United Kingdom");
    expect(JSON.stringify(profile), "profile data").not.toContain("Homesby");
    expect(JSON.stringify(profile), "profile data").not.toContain("Ireland");
    expect(dir.describeProfile(profile), "generated bio").not.toContain("Homesby");
    // The member's own address may still be searched for; it must not be found.
    expect((await dir.listDirectory({ q: "Homesby" })).entries.map((e) => e.id)).not.toContain(id);
  });

  it("shows no town at all when they publish neither their address nor a practice town", async () => {
    const id = await person("Notown", "active", { directoryUseHomeAddress: false });
    await db.insert(schema.memberWorkLocations).values({ memberId: id, postcode: "SW4 7AA", latitude: 51.4622, longitude: -0.138 });

    expect((await dir.listDirectory()).entries.find((e) => e.id === id)!.town).toBe("");
    expect((await dir.getDirectoryProfile("notown"))!.town).toBe("");
  });

  it("shows no country when the first practice is placed by a town alone", async () => {
    const id = await person("Abroad", "active", { directoryUseHomeAddress: false });
    await db.insert(schema.memberWorkLocations).values({ memberId: id, town: "Paris" });

    expect((await dir.listDirectory()).entries.find((e) => e.id === id)!.country).toBe("");
    expect((await dir.getDirectoryProfile("abroad"))!.country).toBe("");
  });

  it("still shows the home town of a member who publishes their own address", async () => {
    const id = await person("Public", "active", { directoryUseHomeAddress: true });

    expect((await dir.listDirectory()).entries.find((e) => e.id === id)!.town).toBe("Homesby");
    expect((await dir.getDirectoryProfile("public"))!.town).toBe("Homesby");
    expect((await dir.getDirectoryProfile("public"))!.country).toBe("United Kingdom");
  });

  it("🛑 gives a lapsed member with the opt-in left on no public photo, while a listed member and a committee member keep theirs", async () => {
    const lapsed = await person("Lapsed", "lapsed");
    const listed = await person("Listed", "active");
    const committee = await person("Officer", "lapsed", { directoryOptIn: false, showCommitteePhoto: true });
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Treasurer", grouping: "exec", position: 0 }).returning();
    await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId: committee, position: 0 });

    expect(await svc.getMemberPhoto(null as never, lapsed), "anonymous, lapsed").toBeNull();
    expect((await svc.getMemberPhoto(null as never, listed))?.public, "anonymous, listed").toBe(true);
    expect((await svc.getMemberPhoto(null as never, committee))?.public, "anonymous, committee").toBe(true);

    // Self access is unchanged, and is not public.
    const own = await svc.getMemberPhoto({ id: lapsed, role: "member" } as never, lapsed);
    expect(own?.public).toBe(false);
  });

  // 🛑 A BULK COPY IS SLOW: the photo route answers 429 past the per-visitor
  // limit and not before. The window is pre-filled to one short of it rather
  // than walked up to, so the test costs two requests, not two thousand.
  it("refuses a visitor's photo requests past the hourly limit, and not before; staff are never limited", async () => {
    const rate = await import("../../src/services/directory-rate.js");
    const route = await import("../../src/pages/api/members/[id]/photo.js");
    const id = await person("Listed", "active");
    const ip = "2001:db8:1::1";
    const limit = rate.DIRECTORY_LIMITS.photo.perHour;
    expect(limit).toBe(250);
    await db.insert(schema.rateLimits).values({ key: `directory-photo:${ip}`, count: limit - 1 });

    const get = () =>
      route.GET({
        params: { id },
        locals: { actor: null },
        request: new Request(`http://localhost/api/members/${id}/photo`, { headers: { "x-forwarded-for": ip } }),
        clientAddress: ip,
      } as never) as Promise<Response>;

    expect((await get()).status, "the last allowed request").not.toBe(429);
    expect((await get()).status, "one past the limit").toBe(429);
    // Another visitor is unaffected, and signed-in staff are never counted.
    expect(await rate.allowDirectoryHit("photo", "2001:db8:2::1", false)).toBe(true);
    expect(await rate.allowDirectoryHit("photo", ip, true)).toBe(true);
  });

  it("lets a Cloudflare-verified crawler past the photo limit, and nobody who merely sends the header", async () => {
    const rate = await import("../../src/services/directory-rate.js");
    const route = await import("../../src/pages/api/members/[id]/photo.js");
    const id = await person("Listed", "active");
    const token = "integration-bot-token";
    process.env.VERIFIED_BOT_TOKEN = token;
    try {
      const limit = rate.DIRECTORY_LIMITS.photo.perHour;
      const get = (peer: string, header?: string) =>
        route.GET({
          params: { id },
          locals: { actor: null },
          request: new Request(`http://localhost/api/members/${id}/photo`, {
            headers: { "x-forwarded-for": peer, ...(header ? { [rate.VERIFIED_BOT_HEADER]: header } : {}) },
          }),
          clientAddress: peer,
        } as never) as Promise<Response>;
      // Each address is already at the limit.
      for (const ip of ["162.158.9.1", "162.158.9.2", "2001:db8:5::1"]) {
        await db.insert(schema.rateLimits).values({ key: `directory-photo:${ip}`, count: limit });
      }
      expect((await get("162.158.9.1", token)).status, "verified crawler through Cloudflare").not.toBe(429);
      expect((await get("162.158.9.2")).status, "through Cloudflare, no header").toBe(429);
      expect((await get("2001:db8:5::1", token)).status, "header sent straight to the box").toBe(429);
    } finally {
      delete process.env.VERIFIED_BOT_TOKEN;
    }
  });

  it("allows a visitor 20 profile pages an hour and refuses the 21st", async () => {
    const rate = await import("../../src/services/directory-rate.js");
    const ip = "2001:db8:3::1";
    expect(rate.DIRECTORY_LIMITS.profile.perHour).toBe(20);
    for (let i = 0; i < 20; i++) expect(await rate.allowDirectoryHit("profile", ip, false)).toBe(true);
    expect(await rate.allowDirectoryHit("profile", ip, false)).toBe(false);
  });
});

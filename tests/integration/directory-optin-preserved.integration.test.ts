import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();
const at = (rel: string) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));

// 🛑 SAVING THE PUBLIC PROFILE MUST NOT UNLIST ANYBODY.
//
// An unticked checkbox posts NOTHING, so "absent" and "off" read the same
// unless the form marks that it carries the switch. The switch lives on
// /account with a route of its own; the profile form posts without it, and a
// field a form does not send is never written.

describe.skipIf(!hasDb)("saving the profile leaves the listing alone (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [m] = await db
      .insert(schema.members)
      .values({ email: "listed@example.org", firstName: "Dana", lastName: "Listed", directoryOptIn: true, town: "Bristol", country: "United Kingdom" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  const isListed = async () =>
    (await db.select({ o: schema.members.directoryOptIn }).from(schema.members).where(eq(schema.members.id, memberId)))[0]?.o;

  it("an update that says nothing about the listing leaves it ON", async () => {
    await account.updateOwnProfile({ id: memberId, role: "member" }, { bio: "A new bio." });
    expect(await isListed(), "a profile save must not unlist somebody").toBe(true);
  });

  it("an explicit false still unlists — the switch itself must work", async () => {
    await account.updateOwnProfile({ id: memberId, role: "member" }, { directoryOptIn: false });
    expect(await isListed()).toBe(false);
  });

  // The service can only honour `undefined` if the ROUTE sends it. The profile
  // form does not carry the switch, so its route never names the field: a
  // checkbox it does not post would read as "off" and unlist the member.
  it("the profile route never writes the listing switch", () => {
    const route = readFileSync(at("src/pages/api/account/profile.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(route).not.toContain("directoryOptIn");
  });

  it("🛑 a field the form does not send is not written — absent is not empty", async () => {
    // `str()` returns "" for an absent field and "" is a value, so the route
    // reads optional fields through form.has(), and updateOwnProfile ignores
    // undefined.
    await db.update(schema.members).set({ firstName: "Dana", lastName: "Listed", bio: "Original bio." }).where(eq(schema.members.id, memberId));
    await account.updateOwnProfile({ id: memberId, role: "member" }, { bio: "Changed." });
    const [m] = await db.select({ f: schema.members.firstName, l: schema.members.lastName, b: schema.members.bio }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(m?.l, "a save that says nothing about the surname must not erase it").toBe("Listed");
    expect(m?.f).toBe("Dana");
    expect(m?.b).toBe("Changed.");
  });

  it("🛑 the switch has its own route, so flicking it cannot blank a profile", () => {
    // A route that changes one thing cannot blank the rest of a profile.
    // Comments stripped first: this asserts about CODE, and the route's own
    // comment names the very fields it must not touch.
    const listing = readFileSync(at("src/pages/api/account/listing.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(listing).toContain("directoryOptIn");
    for (const field of ["firstName", "lastName", "bio", "accreditation", "registeredWith", "memberOf", "languages", "website"]) {
      expect(listing, `the listing route must not touch ${field}`).not.toContain(field);
    }
    const account = readFileSync(at("src/pages/account.astro"), "utf8");
    expect(account).toContain('action="/api/account/listing"');
  });
});

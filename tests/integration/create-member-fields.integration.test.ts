import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Every field you can type on "Add person" survives being saved.
//
// The route builds its call to createMember() as a hand-typed whitelist, and
// createMember builds its insert the same way, so a field can be dropped
// silently in either place: you type a value, the record saves, and the value
// is simply not there afterwards. `country` is the easy one to lose: it is read
// for the geocoder query, so it can look used while missing from the row.
//
// So the test is deliberately about the CLASS and not about one field: fill
// every field with a distinguishable value, save, read the row back, and
// require all of them.
//
// 🛑 It exercises the SERVICE. It cannot see the route's whitelist — nothing
// here imports an HTTP handler — so the route keeps its own note in
// src/pages/api/members.ts.
describe.skipIf(!hasDb)("createMember keeps every field it is given (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  // Typed loosely on purpose: Actor is a service-layer type and this file only
  // needs an id and a role to get past the section gate.
  const ACTOR_ID = "00000000-0000-4000-8000-00000000dead";
  const actor = { id: ACTOR_ID, role: "superadmin" } as unknown as Parameters<typeof members.createMember>[0];

  // No postcode: this is the international shape CLAUDE.md calls out, and it is
  // the one where the country is not decoration but half of the only address the
  // Society holds.
  const INPUT = {
    name: "Field Roundtrip",
    email: "field.roundtrip@example.net",
    town: "Tromso",
    country: "Norway",
    phone: "+47 12 34 56 78",
    address: "Storgata 1",
    addressLine2: "2. etasje",
    workEmail: "practice@example.net",
    accreditation: "Other",
    bio: "A bio that must survive the save.",
  };

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
    await db.insert(schema.members).values({ id: ACTOR_ID, email: "actor@example.org", firstName: "A", lastName: "Ctor" });
  });
  afterAll(async () => {
    await resetDb();
  });

  it("writes every field back to the row", async () => {
    await members.createMember(actor, INPUT);
    const [row] = await db.select().from(schema.members).where(eq(schema.members.email, INPUT.email)).limit(1);
    expect(row, "the member was not created").toBeTruthy();

    // Compared as one object so a failure names EVERY missing field at once,
    // rather than stopping at the first and hiding the rest — which is how
    // `country` sat behind `postcode` and `workEmail` for a month.
    expect({
      name: row!.fullName,
      email: row!.email,
      town: row!.town,
      country: row!.country,
      phone: row!.phone,
      address: row!.address,
      addressLine2: row!.addressLine2,
      workEmail: row!.workEmail,
      accreditation: row!.accreditation,
      bio: row!.bio,
    }).toEqual(INPUT);
  });
});

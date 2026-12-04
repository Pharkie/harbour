import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The filing ROUTE — archive / reinstate / erase over HTTP.
//
// The services beneath have their own tests. What is tested here is the
// transport: that the cap of one holds at the API boundary, that reinstating
// restores nothing but the record, and that the name gate is enforced
// server-side rather than only by a disabled button in the dialog.

describe.skipIf(!hasDb)("member filing route (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/members/[id]/filing.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  /** A minimal Astro APIContext — jsonRoute only passes it through. */
  const ctx = (id: string, body?: unknown) =>
    ({
      params: { id },
      request: new Request("http://localhost/api", { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
      locals: { actor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    }) as any;

  const read = async () => {
    const [m] = await db
      .select({ filingState: schema.members.filingState, directoryOptIn: schema.members.directoryOptIn, marketingOptIn: schema.members.marketingOptIn })
      .from(schema.members)
      .where(eq(schema.members.id, memberId));
    return m!;
  };

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/members/[id]/filing.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    const [m] = await db
      .insert(schema.members)
      .values({ email: "member@example.org", firstName: "Ada", lastName: "Lovelace", directoryOptIn: true, marketingOptIn: true })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  it("archives, and archiving turns the consent flags off", async () => {
    const res = await route.POST(ctx(memberId, { action: "archive", reason: "Lapsed 24 months" }));
    expect(res.status).toBe(200);
    const m = await read();
    expect(m.filingState).toBe("archived");
    expect(m.directoryOptIn).toBe(false);
    expect(m.marketingOptIn).toBe(false);
  });

  it("REINSTATES THE RECORD AND NOTHING ELSE", async () => {
    // The single most likely thing to be built wrong (§29): the tempting
    // implementation snapshots consent on archive and restores it here, which
    // silently re-lists somebody publicly and re-subscribes them to mail they
    // never re-consented to. There is no flag on this route to ask for it, and
    // there must not be one.
    // A former member: a lapsed membership row is what files them `member` again.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "lapsed" });
    await route.POST(ctx(memberId, { action: "archive" }));
    await route.POST(ctx(memberId, { action: "reinstate" }));
    const m = await read();
    expect(m.filingState).toBe("member");
    expect(m.directoryOptIn).toBe(false);
    expect(m.marketingOptIn).toBe(false);
  });

  it("refuses to erase on a mistyped name, and the record survives", async () => {
    const res = await route.POST(ctx(memberId, { action: "erase", typedName: "Ada Lovelance" }));
    expect(res.status).toBe(400);
    expect(await read()).toBeTruthy();
  });

  it("erases when the typed name matches, trimmed and case-insensitively", async () => {
    const res = await route.POST(ctx(memberId, { action: "erase", typedName: "  ada   LOVELACE " }));
    expect(res.status).toBe(200);
    const [gone] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(gone).toBeUndefined();
  });

  it("rejects an unknown action rather than doing something plausible", async () => {
    const res = await route.POST(ctx(memberId, { action: "delete" }));
    expect(res.status).toBe(400);
    expect(await read()).toBeTruthy();
  });

  it("returns the inventory with a reason on every kept line", async () => {
    const res = await route.GET(ctx(memberId));
    const d = (await res.json()) as { inventory: { deleted: unknown[]; kept: { reason: string }[] } };
    expect(d.inventory.deleted.length).toBeGreaterThan(0);
    // We cannot promise total erasure, so nothing kept may appear without its
    // reason — that sentence is what staff repeat to the member (§25).
    for (const k of d.inventory.kept) expect(k.reason.trim()).not.toBe("");
  });

  it("HAS NO BULK FORM, and the source says so", () => {
    // §28: "a single-record erase endpoint that accepts an array is the same
    // thing wearing a different hat." Read the route's own source rather than
    // trusting a call that happens not to pass one — this is the rule that gets
    // quietly relaxed by someone adding a "just for admins" batch path.
    const raw = readFileSync(fileURLToPath(new URL("../../src/pages/api/members/[id]/filing.ts", import.meta.url)), "utf8");
    // COMMENTS STRIPPED FIRST. The route carries a standing warning that says
    // `ids: string[]` in prose, and the first version of this test matched its
    // own warning — a guard that fires on the note telling you not to do the
    // thing, rather than on the thing.
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(code).not.toMatch(/\bids\s*[?:]/);
    expect(code).not.toMatch(/memberIds/);
    expect(code).not.toMatch(/string\[\]/);
  });
});

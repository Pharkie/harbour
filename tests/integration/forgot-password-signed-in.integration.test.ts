import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

const queued: { email: string }[] = [];
vi.mock("../../src/services/jobs.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/jobs.js")>()),
  enqueueAddressRequest: async (request: { email: string }) => void queued.push(request),
}));

/**
 * Somebody signed in with no password asks for the link to set one: it goes to
 * the address on their record, whatever the request says. Everyone else's
 * request is the address they typed, as before.
 */
describe.skipIf(!hasDb)("asking for a password link while signed in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let forgot: typeof import("../../src/pages/api/auth/forgot-password.js");

  const OWN = "own.address@example.org";
  const TYPED = "somebody.else@example.org";
  let id = "";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    forgot = await import("../../src/pages/api/auth/forgot-password.js");
  });
  afterAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    queued.length = 0;
    const [row] = await db.insert(schema.members).values({ email: OWN, firstName: "Own", lastName: "Address", fullName: "Own Address" }).returning({ id: schema.members.id });
    id = row!.id;
  });

  const ask = (member: { id: string } | null, body: Record<string, string>) =>
    forgot.POST({
      request: new Request("http://localhost/x", { method: "POST", body: new URLSearchParams(body) }),
      url: new URL("http://localhost/api/auth/forgot-password"),
      clientAddress: "192.0.2.91",
      locals: { member },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    } as never);

  it("sends to the record's own address, not one in the request", async () => {
    const res = await ask({ id }, { email: TYPED });
    expect(res.headers.get("location")).toBe("/forgot-password?sent=1");
    expect(queued.map((q) => q.email)).toEqual([OWN]);
  });

  it("needs no address in the request at all", async () => {
    await ask({ id }, {});
    expect(queued.map((q) => q.email)).toEqual([OWN]);
  });

  it("uses the typed address for somebody who has a password", async () => {
    await db.insert(schema.authCredentials).values({ memberId: id, type: "password", hashedPassword: "x:y" });
    await ask({ id }, { email: TYPED });
    expect(queued.map((q) => q.email)).toEqual([TYPED]);
  });

  it("uses the typed address for somebody signed out", async () => {
    await ask(null, { email: TYPED });
    expect(queued.map((q) => q.email)).toEqual([TYPED]);
  });

  it("keeps the limit of five requests from one address", async () => {
    for (let i = 0; i < 6; i++) await ask({ id }, {});
    expect(queued).toHaveLength(5);
  });

  const where = async (res: Response | Promise<Response>) => (await res).headers.get("location");

  it("goes back to the form, sending nothing, when there is no address at all (the session ended)", async () => {
    expect(await where(ask(null, {}))).toBe("/forgot-password");
    expect(queued).toEqual([]);
  });

  it("says so to somebody signed in once this connection has asked too often", async () => {
    for (let i = 0; i < 5; i++) expect(await where(ask({ id }, {}))).toBe("/forgot-password?sent=1");
    expect(await where(ask({ id }, {}))).toBe("/forgot-password?error=limit");
  });

  it("says so once they have been sent the day's links", async () => {
    await db.insert(schema.rateLimits).values({ key: `reset-to:${id}`, count: 3 });
    expect(await where(ask({ id }, {}))).toBe("/forgot-password?error=limit");
    expect(queued).toEqual([]);
  });

  it("answers somebody signed out the same past either limit", async () => {
    await db.insert(schema.rateLimits).values({ key: `reset-to:${id}`, count: 3 });
    for (let i = 0; i < 6; i++) expect(await where(ask(null, { email: OWN }))).toBe("/forgot-password?sent=1");
  });
});

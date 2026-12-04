import { beforeAll, describe, expect, it } from "vitest";

import { resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// GET /api/institutions is People's: through the real route, a Circular editor
// is refused and a Registration admin is let in.
const as = (role: "circular_editor" | "registration_admin") => ({ id: "00000000-0000-4000-8000-000000000002", role, roles: [role] });

describe.skipIf(!hasDb)("GET /api/institutions (integration)", () => {
  let GET: (ctx: never) => Promise<Response>;
  beforeAll(async () => {
    await resetDb();
    GET = (await import("../../src/pages/api/institutions/index.js")).GET as never;
  });
  const call = (role: "circular_editor" | "registration_admin") => GET({ url: new URL("http://localhost/api/institutions"), locals: { actor: as(role) } } as never);

  it("refuses a Circular editor", async () => {
    expect((await call("circular_editor")).status).toBe(403);
  });
  it("lets a Registration admin in", async () => {
    const res = await call("registration_admin");
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("institutions");
  });
});

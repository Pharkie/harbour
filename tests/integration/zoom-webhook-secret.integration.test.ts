import { createHmac } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { zoomSignature } from "../../src/lib/zoom-verify.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// No live Zoom calls: saving a Zoom credential throws away the cached OAuth
// token, which is all this file needs of services/zoom.ts.
vi.mock("../../src/services/zoom.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/zoom.js")>()),
  verifyZoomCredentials: vi.fn(async () => ({ ok: true }) as { ok: true }),
  resetZoomToken: vi.fn(),
}));

// The Zoom webhook's Secret Token is a credential of the add-on, like the OAuth
// three: saved in Settings → Add-ons, encrypted, with ZOOM_WEBHOOK_SECRET on the
// box as the fallback. The endpoint checks every delivery's signature with it,
// and with neither source it refuses everything, as it always has.
describe.skipIf(!hasDb)("the Zoom webhook secret (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let ext: typeof import("../../src/services/extensions.js");
  let route: typeof import("../../src/pages/api/zoom/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let admin: { id: string; role: "superadmin" };

  const SAVED = "secret-token-saved-in-the-admin";
  const ON_THE_BOX = "secret-token-from-the-box-env";

  beforeAll(async () => {
    process.env["EXTENSION_SECRETS_KEY"] ??= "11".repeat(32);
    db = await getTestDb();
    ext = await import("../../src/services/extensions.js");
    route = await import("../../src/pages/api/zoom/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    delete process.env["ZOOM_WEBHOOK_SECRET"];
    const [m] = await db.insert(schema.members).values({ email: "zoom-admin@example.org", firstName: "Zoe", lastName: "Admin" }).returning();
    admin = { id: m!.id, role: "superadmin" };
  });
  afterEach(() => {
    delete process.env["ZOOM_WEBHOOK_SECRET"];
  });

  /** Zoom's endpoint check, signed with `secret` as Zoom signs every delivery. */
  const validate = async (secret: string | null, plainToken = "plain-token-from-zoom") => {
    const raw = JSON.stringify({ event: "endpoint.url_validation", payload: { plainToken } });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "x-zm-request-timestamp": ts };
    if (secret !== null) headers["x-zm-signature"] = zoomSignature(secret, raw, ts);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    const res = await route.POST({ request: new Request("http://localhost/api/zoom/events", { method: "POST", headers, body: raw }) } as any);
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as { plainToken: string; encryptedToken: string }) : await res.text() };
  };

  const hmac = (secret: string, token: string) => createHmac("sha256", secret).update(token).digest("hex");

  it("checks deliveries with the secret saved in Settings → Add-ons, stored encrypted", async () => {
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_WEBHOOK_SECRET: SAVED });

    const [r] = await db.select().from(schema.extensionSettings).where(eq(schema.extensionSettings.key, "zoom"));
    expect(r!.secrets["ZOOM_WEBHOOK_SECRET"]).toMatch(/^enc:v1:/);
    expect(JSON.stringify(r)).not.toContain(SAVED);

    const ok = await validate(SAVED);
    expect(ok.status).toBe(200);
    // Answered with the saved secret: the handshake Zoom checks before it saves
    // the subscription.
    expect(ok.body).toEqual({ plainToken: "plain-token-from-zoom", encryptedToken: hmac(SAVED, "plain-token-from-zoom") });
    expect((await validate("someone-elses-token")).status).toBe(403);
    expect((await validate(null)).status).toBe(403);
  });

  it("falls back to ZOOM_WEBHOOK_SECRET on the box, and the admin's wins over it", async () => {
    process.env["ZOOM_WEBHOOK_SECRET"] = ON_THE_BOX;
    expect((await ext.extensionStatus("zoom"))!.secretSources["ZOOM_WEBHOOK_SECRET"]).toBe("server");
    const fromEnv = await validate(ON_THE_BOX);
    expect(fromEnv.status).toBe(200);
    expect(fromEnv.body).toMatchObject({ encryptedToken: hmac(ON_THE_BOX, "plain-token-from-zoom") });

    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_WEBHOOK_SECRET: SAVED });
    expect((await validate(ON_THE_BOX)).status).toBe(403);
    expect((await validate(SAVED)).status).toBe(200);

    // Clearing it in the admin hands the endpoint back to the box's value.
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_WEBHOOK_SECRET: "" });
    expect((await validate(ON_THE_BOX)).status).toBe(200);
  });

  it("refuses every delivery with neither, as it always has", async () => {
    // Signed with the empty string, the one value an unset secret could be
    // mistaken for.
    for (const signedWith of [null, "", "any-token-at-all"]) {
      const res = await validate(signedWith);
      expect(res.status, String(signedWith)).toBe(403);
      expect(res.body).toBe("bad signature");
    }
  });

  it("is required: Zoom cannot be turned on without it, since attendance depends on its deliveries", async () => {
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "acct", ZOOM_CLIENT_ID: "client", ZOOM_CLIENT_SECRET: "client-secret" });
    await expect(ext.setExtensionEnabled(admin, "zoom", true)).rejects.toThrow(/Secret token must be set/);
    expect((await ext.extensionStatus("zoom"))!.missingEnv).toEqual(["ZOOM_WEBHOOK_SECRET"]);
    expect(await ext.extensionLive("zoom")).toBe(false);
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_WEBHOOK_SECRET: SAVED });
    expect((await ext.setExtensionEnabled(admin, "zoom", true)).configured).toBe(true);
    expect(await ext.extensionLive("zoom")).toBe(true);
  });
});

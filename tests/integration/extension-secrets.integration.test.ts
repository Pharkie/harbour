import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 NO LIVE ZOOM CALLS FROM THE SUITE. Turning an add-on on asks the outside
// service whether the credentials actually work, and every credential in this file
// is invented — so against the real endpoint they are all correctly rejected, and
// the suite would both depend on the internet AND fail when it had it.
//
// Mocked at the module the hook loads, so the wiring under test is still real: the
// service resolves its hook, calls verify, and acts on the answer. Only the trip to
// Zoom is replaced. Individual tests override the answer.
vi.mock("../../src/services/zoom.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/zoom.js")>()),
  verifyZoomCredentials: vi.fn(async () => ({ ok: true }) as { ok: true }),
  resetZoomToken: vi.fn(),
}));

// Credentials for an add-on, set in the admin rather than over SSH.
//
// The rule this file exists to hold: a credential goes IN and never comes back
// out. Everything the admin page renders is derived — whether each one is set, and
// which source it came from — and the row itself is ciphertext.
describe.skipIf(!hasDb)("extension credentials (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let ext: typeof import("../../src/services/extensions.js");
  let zoom: typeof import("../../src/services/zoom.js");
  let schema: typeof import("../../src/db/schema/index.js");
  // A REAL member row: extension_settings.updated_by is a foreign key, so a made-up
  // uuid fails on the insert rather than on anything this file is about.
  let admin: { id: string; role: "superadmin" };

  beforeAll(async () => {
    // The box needs an at-rest key or the save path refuses — which is itself a
    // case below. 64 hex chars, the same shape as production's.
    process.env["EXTENSION_SECRETS_KEY"] ??= "11".repeat(32);
    db = await getTestDb();
    ext = await import("../../src/services/extensions.js");
    zoom = await import("../../src/services/zoom.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // Back to "Zoom accepts them" — a test that changed the answer must not
    // decide what the next one sees.
    vi.mocked(zoom.verifyZoomCredentials).mockResolvedValue({ ok: true });
    vi.mocked(zoom.resetZoomToken).mockClear();
    const [m] = await db
      .insert(schema.members)
      .values({ email: "ext-admin@example.org", firstName: "Ext", lastName: "Admin" })
      .returning();
    admin = { id: m!.id, role: "superadmin" };
  });

  const row = async () => (await db.select().from(schema.extensionSettings).where(eq(schema.extensionSettings.key, "zoom")))[0];

  it("stores a credential encrypted, and never in the clear", async () => {
    await ext.setExtensionSecrets(admin, "zoom", {
      ZOOM_ACCOUNT_ID: "acct-1",
      ZOOM_CLIENT_ID: "client-1",
      ZOOM_CLIENT_SECRET: "sh-secret-value",
    });

    const stored = (await row())!.secrets;
    // Ciphertext, marked as such, and the plaintext is nowhere in the row.
    expect(stored["ZOOM_CLIENT_SECRET"]).toMatch(/^enc:v1:/);
    expect(JSON.stringify(stored)).not.toContain("sh-secret-value");
    // …and it round-trips for the service that needs it.
    expect(await ext.extensionSecret("zoom", "ZOOM_CLIENT_SECRET")).toBe("sh-secret-value");
  });

  it("reports which credentials are set and where, and never their values", async () => {
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "acct-1" });
    const status = (await ext.extensionStatus("zoom"))!;

    expect(status.secretSources["ZOOM_ACCOUNT_ID"]).toBe("admin");
    expect(status.missingEnv).toEqual(["ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET"]);
    expect(status.configured).toBe(false);
    // The whole status is serialised to the browser, so nothing in it may be a value.
    expect(JSON.stringify(status)).not.toContain("acct-1");
  });

  it("prefers what the office saved over the server's environment", async () => {
    process.env["ZOOM_ACCOUNT_ID"] = "from-the-box";
    try {
      // With nothing saved, the env is the source.
      expect(await ext.extensionSecret("zoom", "ZOOM_ACCOUNT_ID")).toBe("from-the-box");
      expect((await ext.extensionStatus("zoom"))!.secretSources["ZOOM_ACCOUNT_ID"]).toBe("server");

      // Saving one wins — that is what makes rotating a key in the UI take effect
      // without a deploy, instead of being silently ignored while a stale value
      // sits in the environment.
      await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "rotated-in-the-admin" });
      expect(await ext.extensionSecret("zoom", "ZOOM_ACCOUNT_ID")).toBe("rotated-in-the-admin");
      expect((await ext.extensionStatus("zoom"))!.secretSources["ZOOM_ACCOUNT_ID"]).toBe("admin");

      // Clearing it falls back to the environment rather than to nothing.
      await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "" });
      expect(await ext.extensionSecret("zoom", "ZOOM_ACCOUNT_ID")).toBe("from-the-box");
      expect((await ext.extensionStatus("zoom"))!.secretSources["ZOOM_ACCOUNT_ID"]).toBe("server");
    } finally {
      delete process.env["ZOOM_ACCOUNT_ID"];
    }
  });

  it("lets the add-on be turned on once its credentials are in, with nothing in the env", async () => {
    // The whole point: no ZOOM_* variables on this server at all.
    for (const v of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET"]) delete process.env[v];
    await expect(ext.setExtensionEnabled(admin, "zoom", true)).rejects.toThrow(/must be set/);

    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c", ZOOM_WEBHOOK_SECRET: "d" });
    const on = await ext.setExtensionEnabled(admin, "zoom", true);
    expect(on.enabled).toBe(true);
    expect(on.configured).toBe(true);
    expect(await ext.extensionLive("zoom")).toBe(true);
  });

  // ── The credentials being PRESENT and being RIGHT are different things ───────

  it("refuses to turn the add-on on when the service rejects the credentials", async () => {
    // Otherwise a typo is discovered weeks later, when publishing an event quietly
    // fails to create a meeting — a failure a long way from its cause, in front of
    // somebody who can't fix it.
    for (const v of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET"]) delete process.env[v];
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "wrong", ZOOM_WEBHOOK_SECRET: "d" });
    vi.mocked(zoom.verifyZoomCredentials).mockResolvedValue({
      ok: false,
      rejected: true,
      // Zoom's real words for this, verified against the live token endpoint.
      detail: "Zoom rejected these credentials: Invalid client_id or client_secret.",
    });

    await expect(ext.setExtensionEnabled(admin, "zoom", true)).rejects.toThrow(/Invalid client_id or client_secret/);
    // And it really is still off — a refusal that left it on would be the worst
    // of both.
    expect((await ext.extensionStatus("zoom"))!.enabled).toBe(false);
    expect(await ext.extensionLive("zoom")).toBe(false);
  });

  it("throws away anything minted from the old credentials when they change", async () => {
    // A rotated key otherwise does nothing for up to an hour: the cached token was
    // minted by the OLD app and stays valid, so the save looks like it worked while
    // Harbour carries on as before.
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_CLIENT_SECRET: "first" });
    expect(vi.mocked(zoom.resetZoomToken)).toHaveBeenCalledTimes(1);
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_CLIENT_SECRET: "" });
    expect(vi.mocked(zoom.resetZoomToken)).toHaveBeenCalledTimes(2);
  });

  // ── The audit trail ─────────────────────────────────────────────────────────

  const auditRows = async () => db.select().from(schema.auditLog).orderBy(schema.auditLog.createdAt);

  it("records WHICH credentials were set and cleared, and never what they are", async () => {
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "acct-1", ZOOM_CLIENT_SECRET: "sh-secret-value" });
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "" });

    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(["extension.credentials_changed", "extension.credentials_changed"]);
    expect(rows[0]!.subjectLabel).toBe("Zoom");
    expect(rows[0]!.detail).toMatchObject({ extension: "zoom", set: ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_SECRET"], cleared: [] });
    expect(rows[1]!.detail).toMatchObject({ set: [], cleared: ["ZOOM_ACCOUNT_ID"] });

    // 🛑 The point of the whole store. The trail is exportable, so a credential
    // quoted here would be exactly the leak the encryption prevents.
    expect(JSON.stringify(rows)).not.toContain("sh-secret-value");
    expect(JSON.stringify(rows)).not.toContain("acct-1");
    // subject_id is a foreign key to MEMBERS — an add-on key put there voids the
    // insert silently and the action records nothing at all.
    expect(rows[0]!.subjectId).toBeNull();
  });

  it("records turning an add-on on and off", async () => {
    // Turning it on starts sending member data to an outside company. "Who did
    // that, and when" is the first question afterwards.
    for (const v of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET"]) delete process.env[v];
    await ext.setExtensionSecrets(admin, "zoom", { ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c", ZOOM_WEBHOOK_SECRET: "d" });
    await ext.setExtensionEnabled(admin, "zoom", true);
    await ext.setExtensionEnabled(admin, "zoom", false);

    const actions = (await auditRows()).map((r) => r.action);
    expect(actions).toEqual(["extension.credentials_changed", "extension.turned_on", "extension.turned_off"]);
  });

  it("records nothing at all for someone who isn't a superadmin", async () => {
    await expect(ext.setExtensionSecrets({ id: admin.id, role: "events_admin" }, "zoom", { ZOOM_ACCOUNT_ID: "a" })).rejects.toThrow();
    expect(await auditRows()).toHaveLength(0);
  });
});

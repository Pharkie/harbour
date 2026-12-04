import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

// The send itself is faked: these tests are about the log beside it.
vi.mock("../../src/services/email.js", async (orig) => ({ ...(await orig<typeof import("../../src/services/email.js")>()), sendEmail: vi.fn(async () => ({ ok: true as const, id: "test" })) }));

const hasDb = await testDbAvailable();

// Editable system-email copy: the override overlay, placeholder filling at
// resolve time, partial overrides inheriting defaults, full revert, and authz.
describe.skipIf(!hasDb)("system email overrides (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/system-emails.js");
  let schema: typeof import("../../src/db/schema/index.js");

  // Editing is superadmin-only. Real member rows —
  // setSystemEmailOverride stores updated_by (FK to members).
  let admin: { id: string; role: "superadmin" };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/system-emails.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [a] = await db.insert(schema.members).values({ email: "super@example.org", firstName: "Su", lastName: "Per" }).returning({ id: schema.members.id });
    admin = { id: a!.id, role: "superadmin" };
  });

  it("resolves the built-in default and fills placeholders when unoverridden", async () => {
    const { subject, email } = await svc.resolveSystemEmail("password-reset", { vars: { first_name: "Jane" }, ctaUrl: "https://x/reset/abc" });
    expect(subject).toBe(`Reset your ${ORG_SHORT_NAME} password`);
    expect(email.text).toContain("Dear Jane,");
    expect(email.text).not.toContain("{first_name}");
    expect(email.html).toContain("https://x/reset/abc"); // the live CTA link is injected
  });

  it("applies an override and reflects it at resolve time", async () => {
    await svc.setSystemEmailOverride(admin, "password-reset", { subject: "Choose a new password for the Society", heading: "Password reset requested", body: "Hello {first_name} — reset below." });
    const { subject, email } = await svc.resolveSystemEmail("password-reset", { vars: { first_name: "Sam" }, ctaUrl: "https://x/reset/xyz" });
    expect(subject).toBe("Choose a new password for the Society");
    expect(email.text).toContain("Hello Sam — reset below.");
  });

  it("partial override inherits the untouched fields from the default", async () => {
    await svc.setSystemEmailOverride(admin, "membership-renewal-due", { subject: "Renew your Society membership now" });
    const view = await svc.getEditableEmail(admin, "membership-renewal-due");
    expect(view?.effective.subject).toBe("Renew your Society membership now");
    // heading/body/ctaLabel still the defaults.
    expect(view?.effective.heading).toBe("Your membership is due for renewal");
    // "Add a payment card", not "Renew my membership": the manual renewal notice
    // names the action that is actually on the screen it links to, in the words
    // the account card and welcome step 2b use. What this test is about is the
    // INHERITANCE — an override of the subject alone must leave the other three
    // at their defaults, whatever those defaults say.
    expect(view?.effective.ctaLabel).toBe("Add a payment card");
    expect(view?.override?.subject).toBe("Renew your Society membership now");
    expect(view?.override?.heading).toBeNull();
  });

  it("resetSystemEmailOverride reverts to default", async () => {
    await svc.setSystemEmailOverride(admin, "password-reset", { subject: "X" });
    await svc.resetSystemEmailOverride(admin, "password-reset");
    expect((await svc.getEditableEmail(admin, "password-reset"))?.override).toBeNull();
  });

  it("counts the sends it has recorded, and says the held ones were held", async () => {
    await svc.recordSystemEmailSend("password-reset", false);
    await svc.recordSystemEmailSend("password-reset", true);
    await db.insert(schema.systemEmailSends).values({ key: "password-reset", sentAt: new Date(Date.now() - 100 * 86_400_000) });
    const facts = await svc.systemEmailFactsByKey(admin as never);
    expect(facts["password-reset"]!.usage).toMatchObject({ month: 2, year: 3, held: 1 });
    expect(facts["payment-failed"]!.usage).toMatchObject({ month: 0, year: 0 });
    expect(facts["event-reminder"]!.usage).toMatchObject({ month: 0, year: 0 });
  });

  it("never blocks or delays a send when the log write fails or hangs", async () => {
    const { db: appDb } = await import("../../src/db/client.js");
    const spy = vi.spyOn(appDb, "insert");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The write fails.
      spy.mockImplementationOnce((() => ({ values: () => Promise.reject(new Error("log is down")) })) as never);
      const failed = await svc.sendSystemEmail("password-reset", "someone@example.org");
      expect(failed.result.ok).toBe(true);
      await vi.waitFor(() => expect(err).toHaveBeenCalled());
      // The write never returns: the send still comes back at once.
      spy.mockImplementationOnce((() => ({ values: () => new Promise(() => {}) })) as never);
      const started = Date.now();
      const hung = await svc.sendSystemEmail("password-reset", "someone@example.org");
      expect(hung.result.ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
  });
});

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// issueAdminResetLink: the ONLY staff password control. Superadmin-only, audited,
// and it hands back a link rather than setting a password (the standing decision
// in docs/next.md). Needs a real Postgres.

// A send that really leaves: a link is kept only once its email has gone.
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const, id: "ses-1" }, subject: "s", text: "t", html: "<p>t</p>" })),
}));

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("issueAdminResetLink (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let reset: typeof import("../../src/services/password-reset.js");
  let auth: typeof import("../../src/services/auth.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const opts = { baseUrl: "https://harbour.test", route: "copy" as const };
  // 🛑 A REAL member row, because `audit_log.actor_id` is a foreign key to
  // members and `recordAudit` swallows the violation — a stub actor makes the
  // audit assertions below fail with "no rows" and look like a missing call.
  let superadmin: { id: string; role: "superadmin" };

  beforeAll(async () => {
    db = await getTestDb();
    reset = await import("../../src/services/password-reset.js");
    auth = await import("../../src/services/auth.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db
      .insert(schema.members)
      .values({
        email: "office@example.org",
        firstName: "O",
        lastName: "Ffice",
      })
      .returning({ id: schema.members.id });
    superadmin = { id: staff!.id, role: "superadmin" };
  });

  const mk = async () =>
    (
      await db
        .insert(schema.members)
        .values({ email: "p@example.org", firstName: "P", lastName: "Q" })
        .returning({ id: schema.members.id })
    )[0]!.id;

  it("a welcome link and a reset link consumed at once: one wins, the other is invalid, one password row", async () => {
    // Repeated, because the race is timing: a few rounds make a lost one certain to show.
    for (let round = 0; round < 15; round++) {
      const [m] = await db
        .insert(schema.members)
        .values({
          email: `race${round}@example.org`,
          firstName: "R",
          lastName: "R",
        })
        .returning({ id: schema.members.id });
      const id = m!.id;
      const { createHash } = await import("node:crypto");
      const expiresAt = new Date(Date.now() + 3600_000);
      const tokens = {
        welcome: `welcome-token-${round}`,
        reset: `reset-token-${round}`,
      };
      for (const [purpose, token] of Object.entries(tokens)) {
        await db
          .insert(schema.passwordResetTokens)
          .values({
            id: createHash("sha256").update(token).digest("hex"),
            memberId: id,
            expiresAt,
            purpose,
          });
      }
      // Both start in the same tick, each on its own pooled connection.
      const settled = await Promise.allSettled([
        reset.resetPassword(tokens.welcome, "welcome-chosen-pw-1"),
        reset.resetPassword(tokens.reset, "reset-chosen-pw-2"),
      ]);
      // Neither throws (a deadlock would reject), exactly one is ok, the other the normal invalid answer.
      expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
      const results = settled
        .map(
          (r) => (r as PromiseFulfilledResult<{ result: string }>).value.result,
        )
        .sort();
      expect(results).toEqual(["invalid", "ok"]);
      const winner = settled.findIndex(
        (r) =>
          (r as PromiseFulfilledResult<{ result: string }>).value.result ===
          "ok",
      );
      const creds = await db
        .select({ hash: schema.authCredentials.hashedPassword })
        .from(schema.authCredentials)
        .where(eq(schema.authCredentials.memberId, id));
      expect(creds).toHaveLength(1);
      expect(
        auth.verifyPassword(
          creds[0]!.hash!,
          ["welcome-chosen-pw-1", "reset-chosen-pw-2"][winner]!,
        ),
      ).toBe(true);
    }
  });

  it("copy returns a working link; send withholds it", async () => {
    const id = await mk();
    const copied = await reset.issueAdminResetLink(superadmin, id, opts);
    expect(copied.link).toMatch(
      /^https:\/\/harbour\.test\/reset-password\/[\w-]+$/,
    );

    // The link is the whole capability: consuming it must set a password.
    const token = copied.link!.split("/").pop()!;
    expect(
      (await reset.resetPassword(token, "chosen-by-member-1")).result,
    ).toBe("ok");
    const [cred] = await db
      .select({ hash: schema.authCredentials.hashedPassword })
      .from(schema.authCredentials)
      .where(eq(schema.authCredentials.memberId, id));
    expect(auth.verifyPassword(cred!.hash!, "chosen-by-member-1")).toBe(true);

    // `send` must never hand the token back to the caller — it goes to the
    // member's inbox or nowhere.
    const sent = await reset.issueAdminResetLink(superadmin, id, {
      ...opts,
      route: "send",
    });
    expect(sent.link).toBeNull();
    expect(sent.email).toBe("p@example.org");
  });

  it("works for a member who has never had a password", async () => {
    // The forgotten-password route needs an existing credential and so is
    // useless to a migrated member — who is exactly who staff are ringing about.
    const id = await mk();
    const { link } = await reset.issueAdminResetLink(superadmin, id, opts);
    expect(
      (
        await reset.resetPassword(
          link!.split("/").pop()!,
          "first-ever-password-1",
        )
      ).result,
    ).toBe("ok");
  });

  it("issuing again invalidates the link already out there", async () => {
    const id = await mk();
    const first = await reset.issueAdminResetLink(superadmin, id, opts);
    await reset.issueAdminResetLink(superadmin, id, opts);
    expect(
      (
        await reset.resetPassword(
          first.link!.split("/").pop()!,
          "should-not-work-1",
        )
      ).result,
    ).toBe("invalid");
  });

  it("audits both routes without ever recording the token", async () => {
    const id = await mk();
    const { link } = await reset.issueAdminResetLink(superadmin, id, opts);
    await reset.issueAdminResetLink(superadmin, id, { ...opts, route: "send" });

    const rows = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.subjectId, id));
    const links = rows.filter((r) => r.action === "member.password_reset_link");
    expect(links).toHaveLength(2);
    expect(
      links.map((r) => (r.detail as { route?: string })?.route).sort(),
    ).toEqual(["copy", "send"]);

    // 🛑 An audit row an admin can read must not BE a live credential.
    const token = link!.split("/").pop()!;
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("send follows the member: seven days to one who never set a password, the ordinary hour to one who has", async () => {
    const lifetimeOf = async (id: string) => {
      const [t] = await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, id));
      return { purpose: t!.purpose, ms: t!.expiresAt.getTime() - Date.now() };
    };
    const never = await mk();
    const sentNever = await reset.issueAdminResetLink(superadmin, never, { ...opts, route: "send" });
    expect(sentNever.purpose).toBe("set-password");
    const a = await lifetimeOf(never);
    expect(a.purpose).toBe("set-password");
    expect(Math.abs(a.ms - 7 * 24 * 3600_000)).toBeLessThan(60_000);

    const [other] = await db.insert(schema.members).values({ email: "has@example.org", firstName: "H", lastName: "P" }).returning({ id: schema.members.id });
    await db.insert(schema.authCredentials).values({ memberId: other!.id, type: "password", hashedPassword: auth.hashPassword("already-have-one-1") });
    const sentHas = await reset.issueAdminResetLink(superadmin, other!.id, { ...opts, route: "send" });
    expect(sentHas.purpose).toBe("reset");
    const b = await lifetimeOf(other!.id);
    expect(b.purpose).toBe("reset");
    expect(Math.abs(b.ms - 3600_000)).toBeLessThan(60_000);

    // Copy stays the ordinary hour for a member with no password.
    const [third] = await db.insert(schema.members).values({ email: "third@example.org", firstName: "T", lastName: "P" }).returning({ id: schema.members.id });
    await reset.issueAdminResetLink(superadmin, third!.id, opts);
    expect((await lifetimeOf(third!.id)).purpose).toBe("reset");
  });

  it("refuses an unknown member", async () => {
    const id = await mk();
    await expect(
      reset.issueAdminResetLink(
        superadmin,
        "00000000-0000-0000-0000-0000000000ff",
        opts,
      ),
    ).rejects.toThrow(/not found/i);
    expect(
      await db
        .select()
        .from(schema.passwordResetTokens)
        .where(eq(schema.passwordResetTokens.memberId, id)),
    ).toHaveLength(0);
  });

  it("staff cannot set a password — the members service has no setMemberPassword", async () => {
    // The guard on the decision itself: if somebody reintroduces a staff-set
    // password, this fails rather than the capability quietly returning.
    const members = await import("../../src/services/members.js");
    expect("setMemberPassword" in members).toBe(false);
  });
});

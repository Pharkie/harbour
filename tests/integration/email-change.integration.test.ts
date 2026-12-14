import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ORG_NAME } from "../../src/lib/org.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A MEMBER CHANGING THEIR OWN SIGN-IN EMAIL (services/email-change.ts).
 *
 * What has to hold: the new address is never written by the save; a link goes
 * to the new address; opening it changes the address only for that member,
 * signed in; the old address works until then and is told afterwards; an
 * expired, spent or replaced link changes nothing.
 *
 * The email boundary is faked, so `sendSystemEmail` above it runs for real.
 */
type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("changing your own sign-in email (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let account: typeof import("../../src/services/account.js");
  let change: typeof import("../../src/services/email-change.js");
  let memberId: string;
  let otherId: string;

  const me = () => ({ id: memberId, role: "member" as const });
  const other = () => ({ id: otherId, role: "member" as const });
  const emailOf = async (id: string) => (await db.select({ email: schema.members.email }).from(schema.members).where(eq(schema.members.id, id)))[0]?.email;
  const tokenOf = (path: string) => path.split("/confirm-email/")[1]!;
  /** The path the confirmation email's button carries, read off the text. */
  const linkIn = (text: string) => tokenOf(text.match(/\/confirm-email\/[A-Za-z0-9_-]+/)![0]);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    account = await import("../../src/services/account.js");
    change = await import("../../src/services/email-change.js");
  });

  afterAll(async () => {
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    const [m] = await db.insert(schema.members).values({ email: "jane.hollis@example.org", firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis" }).returning();
    const [o] = await db.insert(schema.members).values({ email: "otto.berger@example.org", firstName: "Otto", lastName: "Berger", fullName: "Otto Berger" }).returning();
    memberId = m!.id;
    otherId = o!.id;
    // Each has signed in with a password of their own, set from an emailed link.
    await db.insert(schema.authCredentials).values([
      { memberId, type: "password", hashedPassword: "scrypt$test" },
      { memberId: otherId, type: "password", hashedPassword: "scrypt$test" },
    ]);
  });

  it("🛑 a record whose address nobody has proved keeps it: no request, and an earlier request is not confirmed", async () => {
    // A guest payment's record: no password, no confirmation link opened.
    const [g] = await db.insert(schema.members).values({ email: "typed-at-checkout@example.org", firstName: "Guest", lastName: "Payer" }).returning();
    const guest = { id: g!.id, role: "member" as const };

    expect(await account.updateOwnProfile(guest, { email: "payer@elsewhere.example" })).toEqual({ ok: false, reason: "email_unproven" });
    expect(sent, "nothing emailed").toHaveLength(0);
    expect(await change.pendingEmailChange(g!.id)).toBeNull();

    // A link already out (asked for before this rule) does not move it either.
    const token = "unproven-record-token-0123456789";
    await db.insert(schema.emailChangeRequests).values({
      id: createHash("sha256").update(token).digest("hex"),
      memberId: g!.id,
      newEmail: "payer@elsewhere.example",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect(await change.confirmEmailChange(guest, token)).toEqual({ state: "invalid" });
    expect(await emailOf(g!.id)).toBe("typed-at-checkout@example.org");

    // Once the address is proved (here, a confirmation link opened), it may move.
    await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(eq(schema.members.id, g!.id));
    expect(await change.confirmEmailChange(guest, token)).toEqual({ state: "changed", newEmail: "payer@elsewhere.example" });
  });

  it("sends a link to the new address and leaves the old one working until it is opened", async () => {
    expect(await account.updateOwnProfile(me(), { email: " Jane@Newmail.example ", phone: "01632 960123" })).toEqual({ ok: true });

    expect(await emailOf(memberId), "the save never writes the new address").toBe("jane.hollis@example.org");
    expect(await change.pendingEmailChange(memberId)).toBe("jane@newmail.example");
    const [row] = await db.select({ phone: schema.members.phone }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(row?.phone, "the rest of the save still lands").toBe("01632 960123");

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "jane@newmail.example", subject: "Confirm your new email address" });
    expect(sent[0]!.text, "no name in an email to an address the account typed").not.toContain("Jane");
    expect(sent[0]!.text).toContain("/confirm-email/");
  });

  it("changes the address only for the member who asked, signed in, and tells the old address", async () => {
    await account.updateOwnProfile(me(), { email: "jane@newmail.example" });
    const token = linkIn(sent[0]!.text);
    sent.length = 0;

    expect(await change.confirmEmailChange(null, token), "signed out: sign in first").toEqual({ state: "sign_in", newEmail: "jane@newmail.example" });
    expect(await change.confirmEmailChange(other(), token), "anybody else: nothing").toEqual({ state: "other_account", newEmail: "jane@newmail.example" });
    expect(await emailOf(memberId)).toBe("jane.hollis@example.org");
    expect(sent).toHaveLength(0);

    expect(await change.confirmEmailChange(me(), token)).toEqual({ state: "changed", newEmail: "jane@newmail.example" });
    expect(await emailOf(memberId)).toBe("jane@newmail.example");
    expect(await change.pendingEmailChange(memberId)).toBeNull();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "jane.hollis@example.org", subject: "Your sign-in email has changed" });
    expect(sent[0]!.text).toContain("Dear Jane,");
    expect(sent[0]!.text).toContain(`You now sign in to the ${ORG_NAME} with jane@newmail.example.`);

    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.email_changed"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: memberId, subjectId: memberId });
    expect(JSON.stringify(audit[0]!.detail), "no addresses in the audit").not.toContain("@");

    expect(await change.confirmEmailChange(me(), token), "their own second visit").toEqual({ state: "changed", newEmail: "jane@newmail.example" });
    expect(await change.confirmEmailChange(other(), token), "spent for anybody else").toEqual({ state: "invalid" });
    expect(sent, "one notice, not one per visit").toHaveLength(1);
  });

  it("lets a link run out, and a newer request replace an older one", async () => {
    await account.updateOwnProfile(me(), { email: "jane@typo.example" });
    const first = linkIn(sent[0]!.text);
    await account.updateOwnProfile(me(), { email: "jane@newmail.example" });
    const second = linkIn(sent[1]!.text);

    expect(await change.pendingEmailChange(memberId)).toBe("jane@newmail.example");
    expect(await change.confirmEmailChange(me(), first), "the typo's link is gone").toEqual({ state: "invalid" });
    expect(await change.confirmEmailChange(me(), second, new Date(Date.now() + 8 * 86_400_000)), "seven days, then nothing").toEqual({ state: "invalid" });
    expect(await emailOf(memberId)).toBe("jane.hollis@example.org");
    expect(await change.confirmEmailChange(me(), "not-a-token")).toEqual({ state: "invalid" });
  });

  it("posting the address back unchanged neither asks again nor cancels a change waiting", async () => {
    await account.updateOwnProfile(me(), { email: "jane@newmail.example" });
    expect(await account.updateOwnProfile(me(), { email: "JANE.HOLLIS@example.org", phone: "07700 900123" })).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(await change.pendingEmailChange(memberId)).toBe("jane@newmail.example");
  });

  it("refuses another member's address when asked, and again if it is taken before the link is opened", async () => {
    expect(await account.updateOwnProfile(me(), { email: "otto.berger@example.org" })).toEqual({ ok: false, reason: "email_taken" });
    expect(sent).toHaveLength(0);
    expect(await change.pendingEmailChange(memberId)).toBeNull();

    await account.updateOwnProfile(me(), { email: "jane@newmail.example" });
    const token = linkIn(sent[0]!.text);
    await db.update(schema.members).set({ email: "jane@newmail.example" }).where(eq(schema.members.id, otherId));
    expect(await change.confirmEmailChange(me(), token)).toEqual({ state: "invalid" });
    expect(await emailOf(memberId)).toBe("jane.hollis@example.org");
  });

  it("stops after five requests in an hour, and keeps the rest of the save", async () => {
    for (let i = 1; i <= 5; i++) expect(await account.updateOwnProfile(me(), { email: `jane${i}@newmail.example` })).toEqual({ ok: true });
    expect(await account.updateOwnProfile(me(), { email: "jane6@newmail.example", phone: "07700 900456" })).toEqual({ ok: false, reason: "email_too_many" });
    expect(sent).toHaveLength(5);
    expect(await change.pendingEmailChange(memberId)).toBe("jane5@newmail.example");
    const [row] = await db.select({ phone: schema.members.phone }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(row?.phone).toBe("07700 900456");
  });
});

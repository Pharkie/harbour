import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// THE TWO SIGN-IN FACTS THE MEMBER RECORD STATES (design §137, §142).
//
// §142 bans "Set", "Off" and "Enabled" as field VALUES: a past participle on its
// own reads as a command, and a tag around one adds the shape of a button. So the
// Sign-in region's fields have to state something that cannot be pressed — a
// date, or a named absence — and `getMemberForAdmin` derives both.
//
// 🛑 THE PASSWORD ONE IS A TRAP, WHICH IS MOST OF WHY THIS FILE EXISTS.
// `auth_credentials` carries `createdAt` and nothing else, and `resetPassword`
// UPDATEs the hash in place rather than replacing the row. So that column is when
// the credential was FIRST made, and it keeps its original value across every
// reset — a plausible-looking, always-present, always-wrong "last changed". The
// honest source is the latest `auth.password_set` audit row.
//
// 🛑 DO NOT "SIMPLIFY AWAY" THE `createdAt` UPDATE IN THE SECOND TEST. It looks
// like incidental setup and it is the entire point: without ageing the
// credential row between the two resets, "first made" and "last changed" fall in
// the same second, the two readings agree by accident, and the test passes
// against a build reading the wrong column. A test that cannot fail for the
// reason it exists is worse than none.
//
// Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the record's sign-in facts (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let reset: typeof import("../../src/services/password-reset.js");
  let schema: typeof import("../../src/db/schema/index.js");
  // 🛑 A REAL member row: `audit_log.actor_id` is a foreign key to members and
  // `recordAudit` swallows the violation, so a stub actor makes the assertions
  // below fail with "no rows" and read like a missing call.
  let superadmin: { id: string; role: "superadmin" };

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    reset = await import("../../src/services/password-reset.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "O", lastName: "Ffice" })
      .returning({ id: schema.members.id });
    superadmin = { id: staff!.id, role: "superadmin" };
  });

  const mk = async () =>
    (await db.insert(schema.members).values({ email: "p@example.org", firstName: "P", lastName: "Q" }).returning({ id: schema.members.id }))[0]!.id;

  it("says nothing rather than guessing when no password change was ever recorded", async () => {
    const id = await mk();
    const full = (await members.getMemberForAdmin(superadmin, id))!;
    // An older member genuinely has no such row — the action predates them. The
    // record NAMES that absence; it does not reach for a date that means
    // something else, and it does not say "Set".
    expect(full.passwordChangedAt).toBe("");
  });

  it("states the date of the LAST password change, not the credential's birthday", async () => {
    const id = await mk();

    // Two resets. If this read `auth_credentials.createdAt` it would answer with
    // the first one for ever, because the second UPDATEs the row in place.
    const first = await reset.issueAdminResetLink(superadmin, id, { baseUrl: "https://harbour.test", route: "copy" });
    expect((await reset.resetPassword(first.link!.split("/").pop()!, "chosen-by-member-1")).result).toBe("ok");

    const [cred] = await db
      .select({ id: schema.authCredentials.id, createdAt: schema.authCredentials.createdAt })
      .from(schema.authCredentials)
      .where(eq(schema.authCredentials.memberId, id));
    expect(cred, "the reset should have created a credential").toBeTruthy();

    // Age the credential row so "first made" and "last changed" cannot coincide.
    // Without this the two readings agree by accident and the test passes on a
    // build that reads the wrong column.
    const longAgo = new Date("2019-03-04T00:00:00Z");
    await db.update(schema.authCredentials).set({ createdAt: longAgo }).where(eq(schema.authCredentials.id, cred!.id));

    const second = await reset.issueAdminResetLink(superadmin, id, { baseUrl: "https://harbour.test", route: "copy" });
    expect((await reset.resetPassword(second.link!.split("/").pop()!, "chosen-by-member-2")).result).toBe("ok");

    const full = (await members.getMemberForAdmin(superadmin, id))!;
    expect(full.passwordChangedAt, "no last-changed date at all").not.toBe("");
    expect(full.passwordChangedAt, "this is the credential's creation date, not its last change").not.toMatch(/2019/);
  });

  it("🛑 ISSUING a reset link is not CHANGING the password, and does not read as one", async () => {
    const id = await mk();
    // Two different acts by two different people: staff issue the link
    // (`member.password_reset_link`), the member consumes it and chooses a
    // password (`auth.password_set`). Only the second is a change, and the
    // record must not tell the office a password moved because somebody sent an
    // email about it — which is the version of this field a hurried
    // implementation reaches for, since the issuing row is the one staff caused.
    await reset.issueAdminResetLink(superadmin, id, { baseUrl: "https://harbour.test", route: "copy" });
    expect(
      (await members.getMemberForAdmin(superadmin, id))!.passwordChangedAt,
      "issuing a link is being reported as a password change",
    ).toBe("");
  });

  it("two-factor reads as an absence until it is CONFIRMED, then as a date", async () => {
    const id = await mk();
    expect((await members.getMemberForAdmin(superadmin, id))!.twoFactorSince).toBe("");

    // Enrolment BEGUN is not two-factor on. `confirmedAt` is the flag, not the
    // row's existence — a member who scanned the code and never proved one signs
    // in with a password alone, so the record must not say they are protected.
    await db.insert(schema.memberTwoFactor).values({ memberId: id, secret: "JBSWY3DPEHPK3PXP" });
    expect(
      (await members.getMemberForAdmin(superadmin, id))!.twoFactorSince,
      "an unconfirmed enrolment is being reported as two-factor on",
    ).toBe("");

    await db.update(schema.memberTwoFactor).set({ confirmedAt: new Date("2026-08-01T00:00:00Z") }).where(eq(schema.memberTwoFactor.memberId, id));
    expect((await members.getMemberForAdmin(superadmin, id))!.twoFactorSince).toMatch(/2026/);
  });

  it("withholds both from a read-only role, in the PAYLOAD and not just the screen", async () => {
    const id = await mk();
    // 🛑 ISSUING A LINK IS NOT SETTING A PASSWORD, so the link has to be
    // CONSUMED for there to be a change to report. `auth.password_set` is
    // written by `resetPassword`; issuing writes `member.password_reset_link`,
    // which is a different act by a different person. The first draft of this
    // test issued without consuming and then asserted a date was present — it
    // failed, correctly, against a service that had never claimed otherwise.
    const { link } = await reset.issueAdminResetLink(superadmin, id, { baseUrl: "https://harbour.test", route: "copy" });
    expect((await reset.resetPassword(link!.split("/").pop()!, "chosen-by-member-1")).result).toBe("ok");
    await db.insert(schema.memberTwoFactor).values({ memberId: id, secret: "JBSWY3DPEHPK3PXP", confirmedAt: new Date() });

    // Same shape as `legalName` and `accessNeeds`: the payload NARROWS for a
    // read-only actor rather than the component hiding what is still in the JSON.
    // A role scoped to another section — events_admin looking up an organiser —
    // has no business knowing when somebody's password last moved.
    const [reader] = await db
      .insert(schema.members)
      .values({ email: "events@example.org", firstName: "E", lastName: "Vents" })
      .returning({ id: schema.members.id });
    const seen = (await members.getMemberForAdmin({ id: reader!.id, role: "events_admin" }, id))!;
    // Absent, not blank: Sign-in and staff access is not a row the Events
    // admin reads.
    expect("passwordChangedAt" in seen).toBe(false);
    expect("twoFactorSince" in seen).toBe(false);

    // Nor the Membership secretary's, though it writes the rest of People: the
    // Sign-in region is the superadmin's, so nothing would draw them.
    const [secretary] = await db
      .insert(schema.members)
      .values({ email: "membership@example.org", firstName: "M", lastName: "Ember" })
      .returning({ id: schema.members.id });
    const asSecretary = (await members.getMemberForAdmin({ id: secretary!.id, role: "registration_admin" }, id))!;
    for (const field of ["passwordChangedAt", "twoFactorSince", "role", "roles"]) expect(field in asSecretary, field).toBe(false);
    expect(asSecretary.email, "the rest of the record is still there").toBeTruthy();

    // …and the superadmin still sees both, so the assertions above are the gate
    // working rather than the facts being absent.
    const full = (await members.getMemberForAdmin(superadmin, id))!;
    expect(full.passwordChangedAt).not.toBe("");
    expect(full.twoFactorSince).not.toBe("");
  });

  it("staff change the sign-in email, and an address another member uses is refused", async () => {
    const id = await mk();
    await db.insert(schema.members).values({ email: "taken@example.org", firstName: "T", lastName: "Aken" });
    await expect(members.updateMember(superadmin, id, { email: "Taken@Example.org" })).rejects.toThrow(/already uses that email/);
    expect((await members.getMemberForAdmin(superadmin, id))!.email).toBe("p@example.org");

    await members.updateMember(superadmin, id, { email: "New.Address@Example.org" });
    expect((await members.getMemberForAdmin(superadmin, id))!.email).toBe("new.address@example.org");
  });
});

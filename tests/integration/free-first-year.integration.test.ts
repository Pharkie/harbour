import { readdirSync, readFileSync } from "node:fs";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { DbOrTx } from "../../src/db/client.js";
import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A FREE FIRST YEAR: APPLIED FOR, CONFIRMED, APPROVED.
 *
 * During the free year the membership is a Harbour row and nothing else
 * (docs/membership-tiers.md decision 4), so it can be granted, lived in and
 * ended with the Stripe keys dormant.
 *
 * 🛑 AND IT GIVES NOTHING UNTIL IT IS CHECKED. Three steps: an application, a
 * link that confirms the address, and the membership secretary. Until the last,
 * the row is `pending`, which every members-only gate refuses.
 *
 * 🛑 STRIPE IS DELIBERATELY NOT CONFIGURED IN THIS FILE, and that is the
 * assertion rather than the setup: a join owing nothing needs no payment
 * processor. The refusals for a paid tier (`payments_not_live`) come from the
 * same absence.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a free first year (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let freeYear: typeof import("../../src/services/free-year.js");
  let staffNotifications: typeof import("../../src/services/staff-notifications.js");
  let checks: typeof import("../../src/services/membership-check.js");
  let reminders: typeof import("../../src/services/renewal-reminders.js");
  let history: typeof import("../../src/services/membership-history.js");
  /** Every system email the services under test asked for, in order. Recorded
   *  rather than mocked away: the real send still runs and still reports the
   *  dormant `not_configured`, so nothing about the flow changes — this is only
   *  a window on WHO was told and about what. */
  const sent: { key: string; to: string | string[] }[] = [];
  /** The tokens in the office's "confirm your address" links. */
  const confirmLinks: string[] = [];
  /** The confirmation links emailed, by address. */
  const links: { to: string | string[]; url: string }[] = [];

  const OPTS = { baseUrl: "https://harbour.test" };
  const DAY = 86_400_000;
  // The three answers the office judges, stored apart so each is checkable.
  const COURSE = "MA Existential Psychotherapy";
  const INSTITUTION = "Regent's University London";
  const REGISTRY = "registry@university.example.org";
  const OFFICE = { id: "", role: "registration_admin" as const };

  let studentTierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    freeYear = await import("../../src/services/free-year.js");
    staffNotifications = await import("../../src/services/staff-notifications.js");
    checks = await import("../../src/services/membership-check.js");
    reminders = await import("../../src/services/renewal-reminders.js");
    history = await import("../../src/services/membership-history.js");

    // Spied BEFORE free-year.js is imported, the pattern membership.integration
    // uses for Stripe: the spy has to be on the namespace the consumer binds to.
    const systemEmails = await import("../../src/services/system-emails.js");
    const reallySend = systemEmails.sendSystemEmail;
    vi.spyOn(systemEmails, "sendSystemEmail").mockImplementation(async (key, to, opts) => {
      sent.push({ key, to });
      if (key === "membership-verify-email") links.push({ to, url: opts?.ctaUrl ?? "" });
      if (key === "address-confirm") confirmLinks.push(opts?.ctaUrl?.split("/verify-email/")[1] ?? "");
      return reallySend(key, to, opts);
    });
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    links.length = 0;
    confirmLinks.length = 0;
    const [student] = await db
      .insert(schema.membershipTiers)
      // 🛑 A REAL PRICE, and twelve free months beside it: a tier priced at 0 is
      // exempt from lapsing and auto-archive for ever (`tierNeverExpires`). The
      // free year (`introductory_free_months`) and the still-training question
      // (`asks_still_training`) are separate facts about the tier.
      .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", introductoryFreeMonths: 12, asksStillTraining: true })
      .returning();
    await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" });
    studentTierId = student!.id;

    // The membership secretary who presses the buttons. A registration admin
    // rather than a superadmin, because that is who docs/roles.md says holds
    // People-write and who this flow is actually for.
    const [secretary] = await db
      .insert(schema.members)
      .values({ email: "secretary@harbour.test", firstName: "Ros", lastName: "Field" })
      .returning();
    OFFICE.id = secretary!.id;
    await grantRoles(OFFICE.id, ["registration_admin"]);
  });

  const joinInput = (email: string, tierSlug: string, over: { course?: string; institution?: string; registryEmail?: string } = {}) => ({
    firstName: "Ada",
    lastName: "Bell",
    email,
    tierSlug,
    course: COURSE,
    institution: INSTITUTION,
    registryEmail: REGISTRY,
    ...over,
  });

  async function membershipRowFor(memberId: string) {
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId)).limit(1);
    return row!;
  }

  /** The token a join just minted, read back out of the row it wrote. The
   *  service returns the path, and the path is the token — this is only here so
   *  a test can say `verify(res.verifyPath!)` and read as the applicant does. */
  const tokenOf = (path: string) => path.replace("/verify-email/", "");

  async function apply(email: string) {
    const res = await membership.startJoin(null, joinInput(email, "student"), OPTS, new Date("2026-10-03T09:30:00Z"));
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("the application was refused");
    return res;
  }

  it("writes an APPLICATION, not a membership — pending, undated, and carrying what they said", async () => {
    const res = await apply("first@example.org");

    expect(res.applied).toBe(true);
    // No date, because nothing has been granted.
    expect(res.freeUntil).toBeNull();
    // Not a sign-in form: what comes next is an email.
    expect(res.landing).toBe("/join/check-your-email");
    expect(res.checkoutUrl).toBeNull();
    expect(res.verifyPath).toMatch(/^\/verify-email\/.+/);

    const row = await membershipRowFor(res.memberId);
    expect(row.status).toBe("pending");
    expect(row.renewalType).toBe("manual");
    expect(row.stripeSubscriptionId).toBeNull();
    expect(row.tierId).toBe(studentTierId);
    expect(row.introductoryCourse).toBe(COURSE);
    // Three answers, stored apart; the registry address is normalised.
    expect(row.introductoryInstitution).toBe(INSTITUTION);
    expect(row.introductoryRegistryEmail).toBe(REGISTRY);
    expect(row.introductoryAppliedAt?.toISOString()).toBe("2026-10-03T09:30:00.000Z");
    // The dates the approval stamps, and nothing else may.
    expect(row.introductoryUntil).toBeNull();
    expect(row.currentPeriodEnd).toBeNull();
    expect(row.startedAt).toBeNull();
    expect(row.introductoryApprovedAt).toBeNull();

    // Pending is not a member: the journal paywall, the archive and the
    // directory are all shut.
    expect(await checks.hasCurrentMembership(res.memberId)).toBe(false);
  });

  // 🛑 ALL THREE ARE REQUIRED. The registry address makes the claim checkable,
  // and a field nobody fills in cannot do that. A refusal leaves no half-account.
  it("refuses an application without the course, the institution or the registry address", async () => {
    for (const over of [{ course: "   " }, { institution: " " }, { registryEmail: "" }]) {
      const email = `silent-${Object.keys(over)[0]!.toLowerCase()}@example.org`;
      expect(await membership.startJoin(null, joinInput(email, "student", over), OPTS), JSON.stringify(over)).toEqual({ ok: false, reason: "missing_course" });
      const [made] = await db.select().from(schema.members).where(eq(schema.members.email, email)).limit(1);
      expect(made).toBeUndefined();
    }
  });

  // 🛑 THE OFFER IS OFF UNTIL THE OFFICE TICKS IT, which is the state the seed
  // and prod are in: the same tier, with the box unticked.
  describe("with the tier's free year switched OFF", () => {
    beforeEach(async () => {
      await db.update(schema.membershipTiers).set({ introductoryFreeMonths: null }).where(eq(schema.membershipTiers.id, studentTierId));
    });

    it("makes the student tier an ordinary paid join — no application, nothing written", async () => {
      // What the UK member tier answers: with the box unticked the tier is not special.
      const res = await membership.startJoin(null, joinInput("switched-off@example.org", "student"), OPTS);
      expect(res).toEqual({ ok: false, reason: "payments_not_live" });

      const [made] = await db.select().from(schema.members).where(eq(schema.members.email, "switched-off@example.org")).limit(1);
      expect(made).toBeUndefined();
    });

    it("refuses to approve an application the tier no longer grants", async () => {
      // The offer switched off while somebody was in the queue: the approval
      // RE-READS the tier rather than trusting the application.
      const [applicant] = await db.insert(schema.members).values({ email: "queued@example.org", firstName: "Ada", lastName: "Bell", emailVerifiedAt: new Date() }).returning();
      await db.insert(schema.memberships).values({
        memberId: applicant!.id,
        tierId: studentTierId,
        status: "pending",
        renewalType: "manual",
        introductoryAppliedAt: new Date("2026-09-01T00:00:00Z"),
        introductoryCourse: COURSE,
        introductoryInstitution: INSTITUTION,
        introductoryRegistryEmail: REGISTRY,
      });

      await expect(freeYear.approveFreeYear(OFFICE, applicant!.id)).rejects.toThrow(/no longer offers a free first year/);
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, applicant!.id)).limit(1);
      expect(row!.status).toBe("pending");
      expect(row!.introductoryUntil).toBeNull();
    });
  });

  it("still refuses a paid join while Stripe is dormant", async () => {
    // Same call, one field different on the tier, so a change that let the free
    // year through by weakening the paid guard fails here.
    const res = await membership.startJoin(null, joinInput("paid@example.org", "uk-member"), OPTS);
    expect(res).toEqual({ ok: false, reason: "payments_not_live" });

    const [made] = await db.select().from(schema.members).where(eq(schema.members.email, "paid@example.org")).limit(1);
    // And it leaves NOTHING behind — the half-account the refusal exists for.
    expect(made).toBeUndefined();
  });

  it("gives a rejoining member nothing, because they have been a member before", async () => {
    // Without the first-time test a tier-level offer is a free year every other
    // year, to anyone willing to let their membership go (decision 5).
    const [m] = await db.insert(schema.members).values({ email: "back@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: studentTierId, status: "lapsed" });
    await db.insert(schema.membershipPeriods).values({
      memberId: m!.id,
      tierId: studentTierId,
      startedAt: new Date("2024-01-01T00:00:00Z"),
      endedAt: new Date("2025-01-01T00:00:00Z"),
      source: "harbour",
    });

    expect(await membership.isFirstTimeMember(m!.id)).toBe(false);
    const res = await membership.startJoin({ id: m!.id, role: "member" }, joinInput("back@example.org", "student"), OPTS);
    // No free year, so the ordinary paid guard applies and Stripe is dormant.
    expect(res).toEqual({ ok: false, reason: "payments_not_live" });
  });

  // 🛑 A MEMBERSHIP THAT ENDED BEFORE ANY NIGHTLY PASS SAW IT LIVE HAS NO PERIOD
  // ROW (`reconcileMembershipPeriods` opens one only for whoever is live), so
  // first-time is judged on the membership rows too. Lapsed and cancelled arrive
  // by different code paths.
  it("refuses a lapsed or cancelled member who has no period row at all", async () => {
    for (const status of ["lapsed", "cancelled"] as const) {
      const [m] = await db.insert(schema.members).values({ email: `${status}@example.org`, firstName: "Ada", lastName: "Bell" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: studentTierId, status });
      const periods = await db.select().from(schema.membershipPeriods).where(eq(schema.membershipPeriods.memberId, m!.id));
      expect(periods, status).toHaveLength(0);

      expect(await membership.isFirstTimeMember(m!.id), status).toBe(false);
      const res = await membership.startJoin({ id: m!.id, role: "member" }, joinInput(`${status}@example.org`, "student"), OPTS);
      expect(res, status).toEqual({ ok: false, reason: "payments_not_live" });
      // No second membership row written beside the old one.
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m!.id)), status).toHaveLength(1);
    }
  });

  it("still counts an abandoned join as first-time — `pending` is the one status that is not a membership", async () => {
    // An unpaid checkout and an unapproved application are both `pending`, and
    // neither is a membership anybody has had: the one exception.
    const [m] = await db.insert(schema.members).values({ email: "abandoned@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: studentTierId, status: "pending", renewalType: "auto" });
    expect(await membership.isFirstTimeMember(m!.id)).toBe(true);
  });

  it("records a contact's marketing box on the confirmed link, a fresh one included, and not before", async () => {
    const [c] = await db.insert(schema.members).values({ email: "quiet@example.org", firstName: "Ada", lastName: "Bell", filingState: "contact", marketingOptIn: false }).returning();
    const optedIn = async () => (await db.select().from(schema.members).where(eq(schema.members.id, c!.id)))[0]!.marketingOptIn;
    const res = await membership.startJoin(null, { ...joinInput("quiet@example.org", "student"), marketingOptIn: true }, OPTS);
    if (!res.ok) throw new Error(res.reason);
    expect(await optedIn()).toBe(false);

    const fresh = await freeYear.resendVerify(c!.id, { ...OPTS, spentToken: tokenOf(res.verifyPath!) });
    await freeYear.verifyEmailToken(tokenOf(fresh!));
    expect(await optedIn()).toBe(true);
  });

  const verifiedAt = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!.emailVerifiedAt;
  /** The token in the newest confirmation link emailed to this address. */
  const emailedTo = (email: string) => links.filter((l) => l.to === email).at(-1)?.url.split("/verify-email/")[1] ?? "";

  it("ends the link sent to the old address when the office changes it, and sends one to the new", async () => {
    const res = await apply("typo@example.org");
    const { updateMember } = await import("../../src/services/members-update.js");
    await updateMember({ id: OFFICE.id, role: "superadmin" }, res.memberId, { email: "right@example.org" });
    // One email to the new address, the application's: not the general one too.
    expect(sent.filter((m) => m.to === "right@example.org").map((m) => m.key)).toEqual(["membership-verify-email"]);

    expect((await freeYear.verifyEmailToken(tokenOf(res.verifyPath!))).ok).toBe(false);
    expect(await verifiedAt(res.memberId)).toBeNull();
    expect((await freeYear.verifyEmailToken(emailedTo("right@example.org"))).ok).toBe(true);
  });

  it("will not approve a confirmed applicant whose address the office then changes, until the new one is confirmed", async () => {
    const res = await apply("was-typo@example.org");
    expect((await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"))).ok).toBe(true);
    const { updateMember } = await import("../../src/services/members-update.js");
    await updateMember({ id: OFFICE.id, role: "superadmin" }, res.memberId, { email: "now-right@example.org" });

    await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(/confirmed their email/i);
    await freeYear.verifyEmailToken(emailedTo("now-right@example.org"));
    await freeYear.approveFreeYear(OFFICE, res.memberId);
  });

  it("lets a declined applicant's corrected address be confirmed by the office's link, then approved", async () => {
    const res = await apply("declined-typo@example.org");
    expect((await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"))).ok).toBe(true);
    await freeYear.declineFreeYear(OFFICE, res.memberId, "Not yet enrolled");
    const { updateMember } = await import("../../src/services/members-update.js");
    const emailChange = await import("../../src/services/email-change.js");
    await updateMember({ id: OFFICE.id, role: "superadmin" }, res.memberId, { email: "declined-right@example.org" });

    await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(/confirmed their email/i);
    // The link the office's change sends, awaited here rather than raced.
    await emailChange.sendAddressConfirm(res.memberId);
    await freeYear.verifyEmailToken(confirmLinks.at(-1)!);
    await freeYear.approveFreeYear(OFFICE, res.memberId);
  });

  it("does the same when the applicant changes their own address", async () => {
    const res = await apply("before@example.org");
    await db.insert(schema.authCredentials).values({ memberId: res.memberId, type: "password", hashedPassword: "x" });
    const { requestEmailChange, confirmEmailChange } = await import("../../src/services/email-change.js");
    const request = await requestEmailChange(res.memberId, "after@example.org");
    if (!request.ok) throw new Error(request.reason);
    await confirmEmailChange({ id: res.memberId, role: "member" }, request.path.split("/").pop()!);

    expect((await freeYear.verifyEmailToken(tokenOf(res.verifyPath!))).ok).toBe(false);
    expect(await verifiedAt(res.memberId)).toBeNull();
    expect((await freeYear.verifyEmailToken(emailedTo("after@example.org"))).ok).toBe(true);
  });

  it("drops the link of a record merged away, so it confirms nothing on the one kept", async () => {
    const res = await apply("gone@example.org");
    const [kept] = await db.insert(schema.members).values({ email: "kept@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers({ id: OFFICE.id, role: "superadmin" }, kept!.id, res.memberId);

    expect((await freeYear.verifyEmailToken(tokenOf(res.verifyPath!))).ok).toBe(false);
    expect(await verifiedAt(kept!.id)).toBeNull();
  });

  it("ends, in its migration, a link already out whose address has since changed, and no other", async () => {
    const changed = await apply("changed@example.org");
    const same = await apply("same@example.org");
    await db.insert(schema.auditLog).values({ actorLabel: "Office", action: "member.email_changed", subjectId: changed.memberId });
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    const file = readdirSync(dir).find((f) => f.endsWith("_end_stale_verify_links.sql"))!;
    await db.execute(sql.raw(readFileSync(new URL(file, dir), "utf8")));

    expect((await freeYear.verifyEmailToken(tokenOf(changed.verifyPath!))).ok).toBe(false);
    expect((await freeYear.verifyEmailToken(tokenOf(same.verifyPath!), new Date("2026-10-04T08:00:00Z"))).ok).toBe(true);
  });

  it("confirms the address without making anybody a member, and puts them in the queue", async () => {
    const res = await apply("confirming@example.org");
    const at = new Date("2026-10-04T08:00:00Z");

    const outcome = await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), at);
    expect(outcome).toEqual({ ok: true, memberId: res.memberId, stage: "awaiting_approval", signIn: true });

    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, res.memberId)).limit(1);
    expect(m!.emailVerifiedAt?.toISOString()).toBe(at.toISOString());

    // 🛑 CONFIRMED IS NOT APPROVED: the link proves the address, not the course.
    const row = await membershipRowFor(res.memberId);
    expect(row.status).toBe("pending");
    expect(row.introductoryUntil).toBeNull();
    expect(await checks.hasCurrentMembership(res.memberId)).toBe(false);

    // Single-use, and a second press says so rather than dead-ending.
    expect(await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), at)).toEqual({ ok: false, reason: "used" });
  });

  it("refuses a token that has expired, and one for a different door", async () => {
    const res = await apply("expiring@example.org");
    // The lifetime is seven days from the join's own instant — see the `now`
    // parameter on `issueVerifyLink`.
    const past = new Date(new Date("2026-10-03T09:30:00Z").getTime() + 8 * DAY);
    expect(await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), past)).toEqual({ ok: false, reason: "expired" });

    // A live WELCOME token presented here is "we don't recognise this", not
    // "expired": answering anything else would let this route report on the
    // state of a token for a different door.
    const pwd = await import("../../src/services/password-reset.js");
    const welcome = (await pwd.issueWelcomeToken(res.memberId)).path;
    expect(await freeYear.verifyEmailToken(welcome.replace("/welcome/", ""))).toEqual({ ok: false, reason: "invalid" });
  });

  it("will not set a password from the confirm link, and will not confirm an address from a password link", async () => {
    const res = await apply("two-doors@example.org");
    const verifyToken = tokenOf(res.verifyPath!);
    // Live by the wall clock too, so a refusal below is about the purpose and
    // never about the join's fixed date falling out of its seven days.
    await db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() + DAY) }).where(eq(schema.passwordResetTokens.memberId, res.memberId));
    const pwd = await import("../../src/services/password-reset.js");
    const credentials = () => db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, res.memberId));
    const before = await credentials();

    // 🛑 The confirm link is not a password link. The reset form refuses it,
    // leaves the password as it was and the link unspent, and neither the reset
    // page nor the welcome page recognises it.
    expect((await pwd.resetPassword(verifyToken, "a-good-enough-password")).result).toBe("invalid");
    expect(await credentials()).toEqual(before);
    expect((await pwd.lookupResetToken(verifyToken, pwd.PASSWORD_PURPOSES)).state).toBe("unknown");
    expect((await pwd.lookupResetToken(verifyToken, ["welcome"])).state).toBe("unknown");
    expect((await pwd.lookupResetToken(verifyToken, ["verify"])).state).toBe("live");
    expect((await freeYear.verifyEmailToken(verifyToken, new Date("2026-10-04T08:00:00Z"))).ok).toBe(true);

    // And the other way: a set-password link is not a confirm link.
    const setPassword = (await pwd.issueSetPasswordToken(res.memberId)).replace("/reset-password/", "");
    expect(await freeYear.verifyEmailToken(setPassword)).toEqual({ ok: false, reason: "invalid" });
    expect((await pwd.lookupResetToken(setPassword, ["verify"])).state).toBe("unknown");
    expect((await pwd.resetPassword(setPassword, "a-good-enough-password")).result).toBe("ok");
  });

  it("will not approve an application whose address is unconfirmed", async () => {
    const res = await apply("unconfirmed@example.org");
    await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(/confirmed their email/i);
    expect((await membershipRowFor(res.memberId)).status).toBe("pending");
  });

  it("starts the year on the day the office approves it, not the day they applied", async () => {
    // 🛑 THE DATE MOVES WITH THE APPROVAL, so a wait for the office costs the
    // member none of their year.
    const res = await apply("approved@example.org");
    await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));

    const approvedOn = new Date("2026-10-17T11:00:00Z");
    const granted = await freeYear.approveFreeYear(OFFICE, res.memberId, approvedOn);
    expect(granted.stage).toBe("granted");
    expect(granted.freeUntil?.toISOString()).toBe("2027-10-17T11:00:00.000Z");

    const row = await membershipRowFor(res.memberId);
    expect(row.status).toBe("active");
    expect(row.renewalType).toBe("manual");
    expect(row.stripeSubscriptionId).toBeNull();
    expect(row.startedAt?.toISOString()).toBe(approvedOn.toISOString());
    // The anniversary, in BOTH columns. `current_period_end` is what lapsing,
    // the account card and the reminder query read, so the free year needs no
    // special case anywhere; `introductory_until` is what says WHY.
    expect(row.currentPeriodEnd?.toISOString()).toBe("2027-10-17T11:00:00.000Z");
    expect(row.introductoryUntil?.toISOString()).toBe("2027-10-17T11:00:00.000Z");
    expect(row.introductoryApprovedBy).toBe(OFFICE.id);

    // NOW they are a member, and everything that was shut is open.
    expect(await checks.hasCurrentMembership(res.memberId)).toBe(true);

    // The trail carries the whole claim that was judged.
    const [entry] = await db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "membership.free_year_approved"), eq(schema.auditLog.subjectId, res.memberId)))
      .limit(1);
    expect(entry!.detail).toMatchObject({ course: COURSE, institution: INSTITUTION, registryEmail: REGISTRY });

    // And it cannot be approved twice.
    await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(/already been approved/i);
  });

  // Anybody can type an address: a link asked for signed in carries no box, and
  // its owner is not known to be the person who ticked.
  it("a join tick does not follow an application made again, signed in", async () => {
    const input = { ...joinInput("retick@example.org", "student"), marketingOptIn: true };
    const first = await membership.startJoin(null, input, OPTS);
    if (!first.ok) throw new Error("the application was refused");
    const again = await membership.startJoin({ id: first.memberId, role: "member" }, input, OPTS);
    if (!again.ok) throw new Error("the second application was refused");

    expect(await freeYear.verifyEmailToken(tokenOf(again.verifyPath!))).toMatchObject({ ok: true });

    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, first.memberId));
    expect([m!.marketingOptIn, m!.marketingOptInSource]).toEqual([false, null]);
  });

  it("declines with a reason, keeps the record findable, and refuses a decline with nothing said", async () => {
    const res = await apply("declined@example.org");
    await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));

    await expect(freeYear.declineFreeYear(OFFICE, res.memberId, "   ")).rejects.toThrow(/Say why/i);

    const said = "We could not find that course at the institution you named.";
    const declinedOn = new Date("2026-10-06T09:00:00Z");
    await freeYear.declineFreeYear(OFFICE, res.memberId, said, declinedOn);

    // 🛑 THE ROW STAYS, STAMPED, so the applicant stays findable in People
    // (`listMembers` shows a person only if they hold a membership row, a ticket
    // or a tag).
    const row = await membershipRowFor(res.memberId);
    expect(row.status).toBe("pending");
    expect(row.introductoryDeclinedAt?.toISOString()).toBe(declinedOn.toISOString());
    expect(row.introductoryDeclinedReason).toBe(said);
    // And still not a member, obviously.
    expect(await checks.hasCurrentMembership(res.memberId)).toBe(false);

    const application = await freeYear.readApplication(res.memberId);
    expect(application?.stage).toBe("declined");
    expect(application?.declinedReason).toBe(said);

    const [entry] = await db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "membership.free_year_declined"), eq(schema.auditLog.subjectId, res.memberId)))
      .limit(1);
    expect((entry!.detail as { reason?: string }).reason).toBe(said);

    // Not twice.
    await expect(freeYear.declineFreeYear(OFFICE, res.memberId, said)).rejects.toThrow(/already been declined/i);

    // They can apply again — they may simply have named the course badly — and
    // the old refusal is cleared rather than sitting under the new application.
    expect(await membership.isFirstTimeMember(res.memberId)).toBe(true);
    const again = await membership.startJoin(
      { id: res.memberId, role: "member" },
      joinInput("declined@example.org", "student", { course: "MSc Existential Psychotherapy", institution: "NSPC" }),
      OPTS,
      new Date("2026-10-08T09:00:00Z"),
    );
    expect(again.ok).toBe(true);
    const reapplied = await membershipRowFor(res.memberId);
    expect(reapplied.introductoryDeclinedAt).toBeNull();
    expect(reapplied.introductoryDeclinedReason).toBeNull();
    expect(reapplied.introductoryCourse).toBe("MSc Existential Psychotherapy");
    // The second application replaces the first answer for answer.
    expect(reapplied.introductoryInstitution).toBe("NSPC");
  });

  // 🛑 THE APPROVAL READS THE ROW, NOT THE APPLICATION, so one press cannot
  // rewrite a membership somebody has BOUGHT as a year the Society gave away.
  describe("a row that is no longer an application", () => {
    /** What `activate_membership` does when a Stripe payment lands on the SAME
     *  row — the applicant paid instead of waiting, from a stale /join tab or a
     *  hand-made POST. `introductory_applied_at` is left exactly where it was,
     *  which is how the queue went on showing them. */
    const paidFor = async (memberId: string, writer: DbOrTx = db) =>
      writer
        .update(schema.memberships)
        .set({
          status: "active",
          renewalType: "auto",
          stripeSubscriptionId: "sub_paid_instead",
          startedAt: new Date("2026-10-05T10:00:00Z"),
          currentPeriodEnd: new Date("2027-10-05T10:00:00Z"),
        })
        .where(eq(schema.memberships.memberId, memberId));

    it("refuses to approve a membership the applicant has since paid for, and leaves it alone", async () => {
      const res = await apply("paid-instead@example.org");
      await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
      await paidFor(res.memberId);

      await expect(freeYear.approveFreeYear(OFFICE, res.memberId, new Date("2026-10-17T11:00:00Z"))).rejects.toThrow(
        "This membership has already started, so there is no free year to approve.",
      );

      // 🛑 NOTHING MOVED: not `renewal_type` (Stripe keeps billing the
      // subscription) and not `current_period_end`.
      const row = await membershipRowFor(res.memberId);
      expect(row.renewalType).toBe("auto");
      expect(row.stripeSubscriptionId).toBe("sub_paid_instead");
      expect(row.currentPeriodEnd?.toISOString()).toBe("2027-10-05T10:00:00.000Z");
      expect(row.introductoryUntil).toBeNull();
      expect(row.introductoryApprovedAt).toBeNull();
    });

    it("leaves the paid membership intact when payment commits during approval", async () => {
      const res = await apply("paid-during-approval@example.org");
      await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));

      let approval: ReturnType<typeof freeYear.approveFreeYear> | undefined;
      await db.transaction(async (tx) => {
        await paidFor(res.memberId, tx);
        approval = freeYear.approveFreeYear(OFFICE, res.memberId, new Date("2026-10-17T11:00:00Z"));
        void approval.catch(() => {});
        // The approval sees the pending snapshot. Commit the payment only once
        // its UPDATE is blocked on the payment transaction's row lock.
        await expect.poll(async () => {
          const [row] = await tx.execute<{ blocked: boolean }>(sql`
            select exists (
              select 1 from pg_locks
              where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
            ) as blocked
          `);
          return row?.blocked;
        }).toBe(true);
      });

      await expect(approval).rejects.toMatchObject({ name: "ServiceError", code: "invalid" });
      expect(await membershipRowFor(res.memberId)).toMatchObject({
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: "sub_paid_instead",
        startedAt: new Date("2026-10-05T10:00:00Z"),
        currentPeriodEnd: new Date("2027-10-05T10:00:00Z"),
        introductoryUntil: null,
        introductoryApprovedAt: null,
      });
      const approvals = await db.select().from(schema.auditLog).where(and(
        eq(schema.auditLog.action, "membership.free_year_approved"),
        eq(schema.auditLog.subjectId, res.memberId),
      ));
      expect(approvals).toEqual([]);
      expect(sent.map((email) => email.key)).not.toContain("membership-welcome");
    });

    it("takes a paid row out of the office's queue, so nobody is invited to press it", async () => {
      // The stage derives from pending-and-applied, so a paid row leaves the
      // queue and its Review button.
      const res = await apply("queue-leaver@example.org");
      await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
      expect((await freeYear.readApplication(res.memberId))?.stage).toBe("awaiting_approval");

      await paidFor(res.memberId);
      expect(await freeYear.readApplication(res.memberId)).toBeNull();
      expect(await freeYear.reviewApplication(OFFICE, res.memberId)).toBeNull();
    });

    it("refuses an erased record, agreeing with the screen that has always excluded one", async () => {
      // The write filters `deleted_at` as the review screen does, so a hand-made
      // POST cannot start a membership on the losing side of a merge.
      const res = await apply("erased@example.org");
      await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
      await db.update(schema.members).set({ deletedAt: new Date("2026-10-10T00:00:00Z") }).where(eq(schema.members.id, res.memberId));

      await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(/hasn't applied for a free first year/i);
      expect((await membershipRowFor(res.memberId)).status).toBe("pending");
    });

    it("refuses an archived record rather than reinstating somebody by side effect", async () => {
      const res = await apply("filed-away@example.org");
      await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
      await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, res.memberId));

      await expect(freeYear.approveFreeYear(OFFICE, res.memberId)).rejects.toThrow(
        "This record is archived. Reinstate it before approving a membership.",
      );
      expect((await membershipRowFor(res.memberId)).status).toBe("pending");
    });
  });

  it("does not offer the year a second time to somebody already living in one", async () => {
    // Pressing Join again refuses rather than claiming a membership was set up.
    const res = await apply("second@example.org");
    await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
    await freeYear.approveFreeYear(OFFICE, res.memberId, new Date("2026-10-05T08:00:00Z"));

    const again = await membership.startJoin({ id: res.memberId, role: "member" }, joinInput("second@example.org", "student"), OPTS, new Date("2026-11-01T00:00:00Z"));
    expect(again).toEqual({ ok: false, reason: "already_member" });
    // One membership row still, unchanged.
    const rows = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, res.memberId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.introductoryUntil?.toISOString()).toBe("2027-10-05T08:00:00.000Z");
  });

  it("never reports a free year for a member it wrote nothing for", async () => {
    // `freeUntil` is what was written, never what was computed: a member with a
    // live UK membership visiting /join?tier=student is refused with no free year.
    const [m] = await db.insert(schema.members).values({ email: "staffmade@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    const [uk] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "uk-member")).limit(1);
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: uk!.id, status: "active", startedAt: new Date("2026-01-01T00:00:00Z") });

    const res = await membership.startJoin({ id: m!.id, role: "member" }, joinInput("staffmade@example.org", "student"), OPTS);
    expect(res.ok).toBe(false);
    if (res.ok) expect(res.freeUntil).toBeNull();
  });

  it("tells only the staff who asked, and only while their role still allows it", async () => {
    // Nobody is subscribed by default, including the membership secretary.
    expect(await staffNotifications.staffToNotify("membership-application")).toHaveLength(0);

    await staffNotifications.setOwnStaffNotifications({ id: OFFICE.id, role: "registration_admin" }, ["membership-application"]);
    expect((await staffNotifications.staffToNotify("membership-application")).map((s) => s.email)).toEqual(["secretary@harbour.test"]);

    // 🛑 THE ROW IS NOT THE PERMISSION. The email carries an applicant's name,
    // address and stated course, so a demotion has to stop it — without anybody
    // remembering to unsubscribe them.
    await grantRoles(OFFICE.id, ["events_admin"]);
    expect(await staffNotifications.staffToNotify("membership-application")).toHaveLength(0);

    // And a role that may not act cannot subscribe in the first place.
    await expect(
      staffNotifications.setOwnStaffNotifications({ id: OFFICE.id, role: "events_admin" }, ["membership-application"]),
    ).rejects.toThrow(/isn't a notification you can receive/i);
  });

  it("sends the year-one email instead of the £ reminder, on its own cadence", async () => {
    // The free year's last two months. A £35-is-renewing notice here would be
    // twice wrong: nothing renews, and there is no card for it to renew on.
    const end = new Date("2027-10-03T09:30:00Z");
    const [m] = await db.insert(schema.members).values({ email: "ending@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTierId,
      status: "active",
      renewalType: "manual",
      currentPeriodEnd: end,
      introductoryUntil: end,
    });

    // T-60 is the free year's own first window, and is outside the manual pair
    // [30, 7] entirely — so a membership left on the ordinary cadence would be
    // silent here.
    const at60 = new Date(end.getTime() - 55 * DAY);
    const due = await reminders.collectDueMembershipReminders(at60);
    expect(due).toHaveLength(1);
    expect(due[0]!.kind).toBe("renewal:membership:manual:T-60:2027");

    const mail = reminders.membershipReminderMail(due[0]!);
    // The student variant, because they have not said whether they are still in
    // training — and it carries the money as well as the question, which the
    // ordinary student template does not.
    expect(mail.key).toBe("membership-first-year-ending-student");
    expect(mail.vars.date).toBe("3 October 2027");
    // `pounds()` drops the pence on a whole amount — the real string, not the
    // one four older templates' samples show.
    expect(mail.vars.price).toBe("£35");
    // 🛑 ONE LINK, TO /account, where the card button is (`freeYearAwaitsCard`):
    // /join refuses a member already in a free year, and the ask reads her own
    // row, so no tier rides in the URL.
    expect(new URL(mail.ctaUrl).pathname).toBe("/account");
    expect(new URL(mail.ctaUrl).searchParams.get("tier"), "no tier to carry — the row is the fact").toBeNull();
  });

  it("asks 'are you still in training?' only when the answer is about something", async () => {
    // Not asked about a renewal eleven months away.
    const end = new Date("2027-10-03T09:30:00Z");
    const [m] = await db.insert(schema.members).values({ email: "asking@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTierId,
      status: "active",
      renewalType: "manual",
      startedAt: new Date("2026-10-03T09:30:00Z"),
      currentPeriodEnd: end,
      introductoryUntil: end,
    });
    const actor = { id: m!.id, role: "member" as const };

    const dayOne = await membership.getStudentCheck(actor, new Date("2026-10-04T00:00:00Z"));
    expect(dayOne.applicable).toBe(false);
    // But the tier DOES ask, which is what tells "not yet" from "not for you".
    expect(dayOne.asked).toBe(true);
    // 🛑 AND NOTHING RENEWS: she has no card; the year ends and she is asked for one.
    expect(dayOne.renewsOn).toBeNull();
    expect(dayOne.freeUntil).toBe("2027-10-03");
    expect(dayOne.pricePennies).toBe(3500);

    // Inside the free year's own 60-day window, it is due.
    const nearTheEnd = await membership.getStudentCheck(actor, new Date(end.getTime() - 55 * DAY));
    expect(nearTheEnd.applicable).toBe(true);
    expect(nearTheEnd.renewsOn).toBeNull();
    expect(nearTheEnd.freeUntil).toBe("2027-10-03");
  });

  it("goes back to the ordinary reminder once the member has paid", async () => {
    // `introductory_until` is never cleared, so "is it set?" would send this
    // email every year for the rest of their membership. The comparison against
    // the period end is what stops it.
    const freeEnded = new Date("2027-10-03T09:30:00Z");
    const paidUntil = new Date("2028-10-03T09:30:00Z");
    const [m] = await db.insert(schema.members).values({ email: "paidup@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTierId,
      status: "active",
      renewalType: "auto",
      currentPeriodEnd: paidUntil,
      introductoryUntil: freeEnded,
      // Answered inside THIS cycle (which opened a year before `paidUntil`), so
      // the student fork is settled and the plain advance notice is what is left
      // to choose. `needsStudentCheck` would otherwise re-ask and mask the thing
      // this test is about.
      studentCheckAnsweredAt: new Date("2028-01-01T00:00:00Z"),
      cardLast4: "4242",
      // 🛑 AND A SUBSCRIPTION: `awaitsCard` asks what will COLLECT the renewal,
      // so a saved card with nothing charging it is a member who must act.
      stripeSubscriptionId: "sub_paid_up",
    });

    const due = await reminders.collectDueMembershipReminders(new Date(paidUntil.getTime() - 10 * DAY));
    expect(due).toHaveLength(1);
    expect(reminders.membershipReminderMail(due[0]!).key).toBe("membership-renewal-advance");
  });

  it("sends a student who added a card in their free year the auto-renewer's notice, still asking the question", async () => {
    // Card capture writes the card, a subscription anchored on the free year's
    // end and `auto`, and leaves the period end on the stamp. Stripe charges the
    // card that day, so the year-one email asking for one would be wrong.
    const end = new Date("2027-10-03T09:30:00Z");
    const [m] = await db.insert(schema.members).values({ email: "carded@example.org", firstName: "Ada", lastName: "Bell" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTierId,
      status: "active",
      renewalType: "auto",
      currentPeriodEnd: end,
      introductoryUntil: end,
      cardBrand: "visa",
      cardLast4: "4242",
      stripeSubscriptionId: "sub_free_year_card",
    });

    expect(await reminders.collectDueMembershipReminders(new Date(end.getTime() - 55 * DAY)), "nothing at the free year's 60-day window").toEqual([]);
    const due = await reminders.collectDueMembershipReminders(new Date(end.getTime() - 10 * DAY));
    expect(due).toHaveLength(1);
    expect(due[0]!.kind).toBe("renewal:membership:auto:T-14:2027");
    const mail = reminders.membershipReminderMail(due[0]!);
    // She has not said whether she is still in training, so the auto-renewer's
    // student variant, which asks.
    expect(mail.key).toBe("membership-renewal-advance-student");
    expect(new URL(mail.ctaUrl).pathname).toBe("/account/student-status");
  });

  it("keeps the grant after the nightly reconciler has run", async () => {
    // 🛑 `introductory_until` IS A COLUMN, NOT A DERIVATION: within a day of the
    // approval the reconciler makes the member no longer "first-time", and a
    // free year re-derived from that would evaporate while they lived in it.
    const res = await apply("stamped@example.org");
    await freeYear.verifyEmailToken(tokenOf(res.verifyPath!), new Date("2026-10-04T08:00:00Z"));
    const approvedOn = new Date("2026-10-05T08:00:00Z");
    await freeYear.approveFreeYear(OFFICE, res.memberId, approvedOn);

    await history.reconcileMembershipPeriods(new Date(approvedOn.getTime() + DAY));
    expect(await membership.isFirstTimeMember(res.memberId)).toBe(false);

    const row = await membershipRowFor(res.memberId);
    expect(row.introductoryUntil?.toISOString()).toBe("2027-10-05T08:00:00.000Z");
    expect(row.status).toBe("active");
  });
});

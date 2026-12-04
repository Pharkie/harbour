import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A staff move OFF a student tier waits for the renewal date:
// the member stays a student until then, and the move applies when the renewal
// is paid. Moves between other tiers, and the student's own "I've finished"
// answer, are unchanged.
describe.skipIf(!hasDb)("a student's tier change waits for the renewal date (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let pending: typeof import("../../src/services/pending-tier-move.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let lapse: typeof import("../../src/services/lapse-memberships.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const NOW = new Date("2026-07-27T12:00:00Z");
  const DAY = 86_400_000;
  const PERIOD_END = new Date(NOW.getTime() + 60 * DAY);
  const NEXT_END = new Date(PERIOD_END.getTime() + 365 * DAY);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    pending = await import("../../src/services/pending-tier-move.js");
    stripe = await import("../../src/services/stripe.js");
    lapse = await import("../../src/services/lapse-memberships.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const aStudent = async (o: { tier?: string; subscriptionId?: string } = {}) => {
    await db.insert(schema.membershipTiers).values([
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", asksStillTraining: true },
      { slug: "student-2", name: "Trainee member", pricePennies: 3000, billingInterval: "year", asksStillTraining: true },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" },
      { slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year" },
    ]);
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, o.tier ?? "student"));
    const [m] = await db.insert(schema.members).values({ email: "s@example.com", firstName: "Stu", lastName: "Dent" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: tier!.id,
      status: "active",
      renewalType: o.subscriptionId ? "auto" : "manual",
      stripeSubscriptionId: o.subscriptionId ?? null,
      currentPeriodEnd: PERIOD_END,
    });
    return m!;
  };

  const row = async (memberId: string) => {
    const [r] = await db
      .select({ slug: schema.membershipTiers.slug, pendingId: schema.memberships.pendingTierId, after: schema.memberships.pendingTierAfter, periodEnd: schema.memberships.currentPeriodEnd, status: schema.memberships.status })
      .from(schema.memberships)
      .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
      .where(eq(schema.memberships.memberId, memberId));
    return r!;
  };
  const changes = (memberId: string) => db.select().from(schema.membershipTierChanges).where(eq(schema.membershipTierChanges.memberId, memberId));
  const audited = async (memberId: string, action: string) =>
    (await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.subjectId, memberId), eq(schema.auditLog.action, action)))).length;

  it("schedules a move off a student tier: still a student, nothing recorded as moved, date unchanged", async () => {
    const m = await aStudent();
    const res = await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect(res.summary).toContain("Student member → UK member on ");
    const r = await row(m.id);
    expect(r.slug).toBe("student");
    expect(r.pendingId).not.toBeNull();
    expect(r.after?.toISOString()).toBe(PERIOD_END.toISOString());
    expect(r.periodEnd?.toISOString()).toBe(PERIOD_END.toISOString());
    expect(await changes(m.id)).toHaveLength(0);
    expect(await audited(m.id, "member.tier_changed")).toBe(0);
    expect(await audited(m.id, "member.tier_move_scheduled")).toBe(1);
  });

  it("applies it when a manual payer's renewal moves the date, as the same history row and audit entry", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });

    // Nothing paid yet: the nightly job leaves it.
    expect(await pending.applyDueTierMoves({ now: NOW })).toBe(0);
    expect((await row(m.id)).slug).toBe("student");

    await db.update(schema.memberships).set({ currentPeriodEnd: NEXT_END }).where(eq(schema.memberships.memberId, m.id));
    await lapse.runLapseJob({ now: new Date(PERIOD_END.getTime() + DAY), force: true });
    const r = await row(m.id);
    expect(r.slug).toBe("uk-member");
    expect(r.pendingId).toBeNull();
    expect(r.periodEnd?.toISOString()).toBe(NEXT_END.toISOString());
    const [c] = await changes(m.id);
    expect(c).toMatchObject({ reason: "change" });
    expect(await audited(m.id, "member.tier_changed")).toBe(1);
  });

  it("applies it when the auto-renewal invoice is paid", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect((await row(m.id)).slug).toBe("student");

    await stripe.applySettlement({ kind: "renew_membership", subscriptionId: "sub_stu", currentPeriodEnd: NEXT_END, invoiceId: "in_1", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
    const r = await row(m.id);
    expect(r.slug).toBe("uk-member");
    expect(r.pendingId).toBeNull();
    expect(await changes(m.id)).toHaveLength(1);
    expect(await audited(m.id, "member.tier_changed")).toBe(1);
  });

  it("does not apply on an invoice for a period already paid", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    await stripe.applySettlement({ kind: "renew_membership", subscriptionId: "sub_stu", currentPeriodEnd: PERIOD_END, invoiceId: "in_0", billingReason: "subscription_update", amountPaidPennies: 0 });
    expect((await row(m.id)).slug).toBe("student");
  });

  it("cancelling the move leaves them a student, and a later renewal moves nobody", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const res = await pending.cancelPendingTierMove(admin, m.id, { now: NOW });
    expect(res.summary).toContain("cancelled");
    expect((await row(m.id)).pendingId).toBeNull();
    await stripe.applySettlement({ kind: "renew_membership", subscriptionId: "sub_stu", currentPeriodEnd: NEXT_END, invoiceId: "in_1", billingReason: "subscription_cycle", amountPaidPennies: 3500 });
    expect((await row(m.id)).slug).toBe("student");
    expect(await changes(m.id)).toHaveLength(0);
    expect(await audited(m.id, "member.tier_move_cancelled")).toBe(1);
  });

  it("naming the tier they are on takes a waiting move back (what an agent's Undo asks for)", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "student", now: NOW });
    expect((await row(m.id)).pendingId).toBeNull();
  });

  it("'Apply now' makes the move at once", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const res = await pending.applyPendingTierMoveNow(admin, m.id, { now: NOW });
    expect(res.toTier).toBe("UK member");
    const r = await row(m.id);
    expect(r.slug).toBe("uk-member");
    expect(r.pendingId).toBeNull();
    expect(r.periodEnd?.toISOString()).toBe(PERIOD_END.toISOString());
    expect(await changes(m.id)).toHaveLength(1);
  });

  it("a lapse drops the move, and a later payment does not apply it", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const late = new Date(PERIOD_END.getTime() + 60 * DAY);
    await lapse.runLapseJob({ now: late, force: true });
    const r = await row(m.id);
    expect(r.status).toBe("lapsed");
    expect(r.pendingId).toBeNull();
    expect(await audited(m.id, "member.tier_move_dropped")).toBe(1);
    expect(r.slug).toBe("student");
  });

  it("a cancelled membership keeps the move through the grace a manual payer gets, then drops it", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    await db.update(schema.memberships).set({ status: "cancelled" }).where(eq(schema.memberships.memberId, m.id));
    expect(await pending.dropEndedTierMoves(new Date(PERIOD_END.getTime() + DAY))).toBe(0);
    expect(await pending.dropEndedTierMoves(new Date(PERIOD_END.getTime() + 31 * DAY))).toBe(1);
    expect((await row(m.id)).pendingId).toBeNull();
  });

  it("a student with auto-renewal off, their year still running, is scheduled, not moved", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu" });
    await db.update(schema.memberships).set({ status: "cancelled", cancelAt: PERIOD_END }).where(eq(schema.memberships.memberId, m.id));
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const r = await row(m.id);
    expect(r.slug).toBe("student");
    expect(r.pendingId).not.toBeNull();
    expect(await changes(m.id)).toHaveLength(0);
  });

  it("the student's own 'finished' answer supersedes a waiting move, and the renewal and the lapse run go on", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const [intl] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "intl-member"));
    await db.update(schema.memberships).set({ studentStillTraining: false, studentNextTierId: intl!.id, studentCheckAnsweredAt: NOW }).where(eq(schema.memberships.memberId, m.id));
    expect((await membership.applyStudentTierMove({ id: m.id, role: "member" }, NOW)).moved).toBe(true);
    let r = await row(m.id);
    expect(r.slug).toBe("intl-member");
    expect(r.pendingId).toBeNull();

    await db.update(schema.memberships).set({ currentPeriodEnd: NEXT_END }).where(eq(schema.memberships.memberId, m.id));
    await expect(lapse.runLapseJob({ now: new Date(PERIOD_END.getTime() + DAY), force: true })).resolves.toBeTypeOf("string");
    r = await row(m.id);
    expect(r.slug).toBe("intl-member");
    expect(await changes(m.id)).toHaveLength(1);
  });

  it("a waiting move onto the tier they already hold is cleared, not applied", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const [st] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
    await db.update(schema.memberships).set({ pendingTierId: st!.id, currentPeriodEnd: NEXT_END }).where(eq(schema.memberships.memberId, m.id));
    expect(await pending.applyDueTierMoves({ now: NOW })).toBe(0);
    expect((await row(m.id)).pendingId).toBeNull();
    expect(await changes(m.id)).toHaveLength(0);
  });

  it("a tier withdrawn while the move waits receives nobody: the move is dropped", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    await db.update(schema.membershipTiers).set({ active: false }).where(eq(schema.membershipTiers.slug, "uk-member"));
    await db.update(schema.memberships).set({ currentPeriodEnd: NEXT_END }).where(eq(schema.memberships.memberId, m.id));
    expect(await pending.applyDueTierMoves({ now: NOW })).toBe(0);
    const r = await row(m.id);
    expect(r.slug).toBe("student");
    expect(r.pendingId).toBeNull();
    expect(await audited(m.id, "member.tier_move_dropped")).toBe(1);
  });

  it("the renewal reminder, /account and the renewal step state the waiting tier and its price", async () => {
    const m = await aStudent();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const reminders = await import("../../src/services/renewal-reminders.js");
    const soon = new Date(PERIOD_END.getTime() - 10 * DAY);
    const [due] = await reminders.collectDueMembershipReminders(soon);
    expect(due).toBeDefined();
    const mail = reminders.membershipReminderMail(due!);
    expect(mail.key).toBe("membership-renewal-due");
    expect(mail.vars).toMatchObject({ tier: "UK member", price: "£50" });

    const { getAccountSummary } = await import("../../src/services/account.js");
    const summary = await getAccountSummary({ id: m.id, role: "member" }, NOW);
    expect(summary?.membership?.tierName).toBe("Student member");
    expect(summary?.membership?.renewsAs).toMatchObject({ tierName: "UK member", price: "£50", interval: "year" });

    const prompt = await membership.ownRenewalPrompt(m.id, NOW);
    expect(prompt).toMatchObject({ tierName: "UK member", price: "£50", movedFrom: { name: "Student member", price: "£35" } });

    // The card step (and an overdue "Renew now") states what the card pays for.
    const card = await membership.ownCardPrompt(m.id, NOW);
    expect(card).toMatchObject({ needed: true, tierName: "UK member", tierSlug: "uk-member", price: "£50", interval: "year" });
  });

  it("the still-training question is not asked while a staff move waits", async () => {
    const m = await aStudent();
    const soon = new Date(PERIOD_END.getTime() - 10 * DAY);
    const member = { id: m.id, role: "member" as const };
    expect((await membership.getStudentCheck(member, soon)).applicable).toBe(true);
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect((await membership.getStudentCheck(member, soon)).applicable).toBe(false);
  });

  it("the training step names the rate now and the tier at renewal while a move waits, answered or not", async () => {
    const m = await aStudent();
    expect(await membership.ownStudentAnswer(m.id)).toBeNull();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    const expected = { currentTier: "Student member", waitingMove: { tierName: "UK member", price: "£50", interval: "year" } };
    expect(await membership.ownStudentAnswer(m.id)).toMatchObject(expected);
    // A member who had answered "still training" before staff moved them reads the same.
    await db.update(schema.memberships).set({ studentStillTraining: true, studentCheckAnsweredAt: NOW }).where(eq(schema.memberships.memberId, m.id));
    expect(await membership.ownStudentAnswer(m.id)).toMatchObject({ stillTraining: true, ...expected });
  });

  it("an Undo of a key's move onto a student tier refuses rather than scheduling the way back", async () => {
    const m = await aStudent();
    const r = await row(m.id);
    const [ms] = await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    const { UNDOABLE } = await import("../../src/services/agent-undo.js");
    const plan = { kind: "tier", id: m.id, membershipId: ms!.id, before: { slug: "uk-member", name: "UK member" }, after: { slug: "student", name: "Student member" }, periodEnd: r.periodEnd!.toISOString(), at: 0 };
    await expect(UNDOABLE.change_membership_tier!.undo(admin, plan)).rejects.toThrow(/off a student tier is done in Harbour/);
    const after = await row(m.id);
    expect(after.slug).toBe("student");
    expect(after.pendingId).toBeNull();
  });

  it("an agent key cannot make or cancel a move off a student tier: it is done in Harbour", async () => {
    const m = await aStudent();
    const { assertTierChange } = await import("../../src/services/agent-changes.js");
    await expect(assertTierChange(admin, m.id, { tier: "UK member" }, NOW)).rejects.toThrow(/off a student tier is done in Harbour/);
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    await expect(assertTierChange(admin, m.id, { tier: "Student member" }, NOW)).rejects.toThrow(/waiting for their renewal/);
  });

  it("moves between non-student tiers, and onto a student tier, still happen now", async () => {
    const uk = await aStudent({ tier: "uk-member" });
    await membership.changeMembershipTier(admin, uk.id, { toSlug: "intl-member", now: NOW });
    expect((await row(uk.id)).slug).toBe("intl-member");
    await membership.changeMembershipTier(admin, uk.id, { toSlug: "student", now: NOW });
    const r = await row(uk.id);
    expect(r.slug).toBe("student");
    expect(r.pendingId).toBeNull();
    expect(await changes(uk.id)).toHaveLength(2);
  });

  it("a student with no renewal date ahead is moved now: there is nothing to wait for", async () => {
    const m = await aStudent();
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(NOW.getTime() - DAY) }).where(eq(schema.memberships.memberId, m.id));
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect((await row(m.id)).slug).toBe("uk-member");
  });

  it("the student's own 'I've finished training' answer still moves them at once", async () => {
    const m = await aStudent();
    const [uk] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "uk-member"));
    await db.update(schema.memberships).set({ studentStillTraining: false, studentNextTierId: uk!.id, studentCheckAnsweredAt: NOW }).where(eq(schema.memberships.memberId, m.id));
    const res = await membership.applyStudentTierMove({ id: m.id, role: "member" }, NOW);
    expect(res.moved).toBe(true);
    expect((await row(m.id)).slug).toBe("uk-member");
  });
});

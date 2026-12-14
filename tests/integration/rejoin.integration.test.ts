import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// SELF-SERVE REJOIN — an archived person coming back through the join form.
//
// An archived person cannot sign in (A1, as designed), so a join flow that
// refused their address with `email_taken` would leave "please sign in to
// renew" as advice they could not take.
//
// 🛑 WHAT THIS FILE IS REALLY GUARDING IS A BOUNDARY, not a feature. A webhook
// guard refuses to re-member an archived person, on the argument that "an
// archived person cannot sign in, so a payment on their subscription is a
// stale mandate rather than somebody rejoining". Self-serve rejoin makes
// exactly one deliberate journey exist. Every test below is either "the
// journey works" or "the refusal is untouched", and the pair only means
// something together — a change that made rejoining work by weakening the
// guard would pass half of them.
//
// Stripe is faked, never called: the key is read into a module-level const at
// import, so it is stubbed BEFORE the dynamic imports, and the SDK is replaced
// so no test can move money. `checkout.sessions.create` records what it was
// given, because the metadata IS the mechanism under test.
const created: { metadata?: Record<string, string>; success_url?: string }[] = [];

// The subscriptions half of the fake, for the OLD-MANDATE tests below. It is a
// little state machine rather than a spy, because what is under test is a
// sequence — retrieve, then cancel, then a redelivery that must find it already
// cancelled — and a spy that answers the same thing every time cannot tell those
// apart. `subs` is what Stripe is holding; anything not in it does not exist,
// which is Stripe's `resource_missing`.
class FakeStripeError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}
const subs = new Map<string, { status: string }>();
const cancelled: string[] = [];
const retrieved: string[] = [];
/** Ids whose `cancel` should blow up, and with what. Stripe having a bad night. */
const cancelRefusedWith = new Map<string, Error>();

vi.mock("stripe", () => {
  class FakeStripe {
    // The real SDK's error class hangs off the default export, and
    // `cancelOneMandate` does `err instanceof Stripe.errors.StripeError` inside
    // a catch. Without this the fake would throw a TypeError from the handler
    // itself, which escapes — so its absence would be a test that passes for the
    // wrong reason, or a suite that fails for one.
    static errors = { StripeError: FakeStripeError };
    checkout = {
      sessions: {
        create: async (params: { metadata?: Record<string, string>; success_url?: string }) => {
          created.push({ ...(params.metadata ? { metadata: params.metadata } : {}), ...(params.success_url ? { success_url: params.success_url } : {}) });
          return { id: "cs_fake", url: "https://checkout.stripe.test/session" };
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string) => {
        retrieved.push(id);
        const s = subs.get(id);
        if (!s) throw new FakeStripeError(`No such subscription: ${id}`, "resource_missing");
        return { id, status: s.status };
      },
      cancel: async (id: string) => {
        const refusal = cancelRefusedWith.get(id);
        if (refusal) throw refusal;
        subs.set(id, { status: "canceled" });
        cancelled.push(id);
        return { id, status: "canceled" };
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("self-serve rejoin (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let archive: typeof import("../../src/services/member-archive.js");
  let auth: typeof import("../../src/services/auth.js");

  let tierId: string;
  let studentTierId: string;

  const PASSWORD = "correct horse battery staple";

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    stripe = await import("../../src/services/stripe.js");
    archive = await import("../../src/services/member-archive.js");
    auth = await import("../../src/services/auth.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    subs.clear();
    cancelled.length = 0;
    retrieved.length = 0;
    cancelRefusedWith.clear();
    const [uk] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning();
    const [student] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "student", name: "Student", pricePennies: 2500, billingInterval: "year", stripePriceId: "price_student" })
      .returning();
    tierId = uk!.id;
    studentTierId = student!.id;
  });

  /**
   * A person as they really are after the auto-archive job has been through:
   * filed away, both consents off with no memory of what they were, a lapsed
   * membership from years ago, and a password that is correct and refused.
   */
  async function anArchivedPerson(email: string, opts: { subscriptionId?: string } = {}) {
    const [m] = await db
      .insert(schema.members)
      .values({
        email,
        firstName: "Arch",
        lastName: "Ived",
        filingState: "archived",
        archivedAt: new Date("2026-01-01"),
        archivedReason: "Lapsed 24 months",
        directoryOptIn: false,
        marketingOptIn: false,
      })
      .returning();
    await db.insert(schema.authCredentials).values({ memberId: m!.id, type: "password", hashedPassword: auth.hashPassword(PASSWORD) });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTierId,
      status: "lapsed",
      renewalType: "manual",
      ...(opts.subscriptionId ? { stripeSubscriptionId: opts.subscriptionId } : {}),
    });
    return m!.id;
  }

  const joinInput = (email: string, over: Record<string, unknown> = {}) => ({
    tierSlug: "uk-member",
    firstName: "Arch",
    lastName: "Ived",
    email,
    password: PASSWORD,
    ...over,
  });

  const memberRow = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0];

  // ── The form ───────────────────────────────────────────────────────────────

  describe("the join form", () => {
    it("recognises an archived address instead of refusing it", async () => {
      const id = await anArchivedPerson("back@example.org");

      const res = await membership.startJoin(null, joinInput("back@example.org"), { baseUrl: "https://x" });

      expect(res).toMatchObject({ ok: true, memberId: id, isNew: false, rejoin: true });
      // Not a new account: the record they had is the record they get back.
      const all = await db.select().from(schema.members).where(eq(schema.members.email, "back@example.org"));
      expect(all).toHaveLength(1);
    });

    it("marks the Checkout Session as a rejoin, which is the only thing that can un-archive anybody", async () => {
      const id = await anArchivedPerson("marked@example.org");

      await membership.startJoin(null, joinInput("marked@example.org", { marketingOptIn: true }), { baseUrl: "https://x" });

      expect(created).toHaveLength(1);
      expect(created[0]!.metadata).toMatchObject({ memberId: id, tierId, rejoinMemberId: id, rejoinMarketingOptIn: "1" });
      // They land on sign-in, not /account: they are still archived at this
      // point and /account would bounce them straight back out.
      expect(created[0]!.success_url).toBe("https://x/sign-in?rejoined=1");
    });

    it("🛑 WRITES NOTHING AT ALL before the payment", async () => {
      const id = await anArchivedPerson("nothing@example.org");
      const before = await memberRow(id);

      await membership.startJoin(null, joinInput("nothing@example.org", { marketingOptIn: true }), { baseUrl: "https://x" });

      // Still archived, still consented to nothing. A checkout that is
      // abandoned, declined or interrupted must leave a person exactly as they
      // were — never half-reinstated, and never able to sign in without paying.
      const after = await memberRow(id);
      expect(after!.filingState).toBe("archived");
      expect(after!.archivedAt).toEqual(before!.archivedAt);
      expect(after!.marketingOptIn).toBe(false);
      expect(after!.directoryOptIn).toBe(false);
      // No membership row was made, so there is nothing for the abandoned-cart
      // sweep to tidy up either.
      const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms).toHaveLength(1);
      expect(ms[0]!.status).toBe("lapsed");
      expect(await auth.findLoginMember("nothing@example.org", PASSWORD)).toBeNull();
    });

    it("🛑 never writes the typed password onto the existing record", async () => {
      const id = await anArchivedPerson("takeover@example.org");
      const [before] = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, id));

      // Somebody who is NOT this person, typing their address and a password of
      // their own choosing. An archived record holds a real name, address and
      // membership history; a join form must not be a way to acquire it.
      await membership.startJoin(null, joinInput("takeover@example.org", { password: "attacker chosen passphrase" }), { baseUrl: "https://x" });

      const creds = await db.select().from(schema.authCredentials).where(eq(schema.authCredentials.memberId, id));
      expect(creds).toHaveLength(1);
      expect(creds[0]!.hashedPassword).toBe(before!.hashedPassword);
    });

    it("still refuses a LAPSED address, whose 'sign in to renew' advice is correct", async () => {
      const [m] = await db.insert(schema.members).values({ email: "lapsed@example.org", firstName: "Lena", lastName: "Prior" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "lapsed", renewalType: "manual" });

      const res = await membership.startJoin(null, joinInput("lapsed@example.org"), { baseUrl: "https://x" });

      // They can sign in, so renewing is the route that exists for them and
      // this one must not quietly grow a second way to do it.
      expect(res).toMatchObject({ ok: false, reason: "email_taken" });
    });

    it("still refuses a CURRENT member's address", async () => {
      const [m] = await db.insert(schema.members).values({ email: "current@example.org", firstName: "Cur", lastName: "Rent" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "auto" });

      expect(await membership.startJoin(null, joinInput("current@example.org"), { baseUrl: "https://x" })).toMatchObject({ ok: false, reason: "email_taken" });
    });

    it("still refuses the losing side of a merge, whose address belongs to another record now", async () => {
      await db.insert(schema.members).values({
        email: "merged@example.org",
        firstName: "Mer",
        lastName: "Ged",
        filingState: "archived",
        deletedAt: new Date(),
      });

      // Archived AND deleted. Reinstating this one would resurrect a duplicate
      // of somebody who already exists under a different row.
      expect(await membership.startJoin(null, joinInput("merged@example.org"), { baseUrl: "https://x" })).toMatchObject({ ok: false, reason: "email_taken" });
    });

    it("still creates an ordinary account for an address nobody has used", async () => {
      const res = await membership.startJoin(null, joinInput("brand.new@example.org"), { baseUrl: "https://x" });

      expect(res).toMatchObject({ ok: true, isNew: true, rejoin: false });
      expect(created[0]!.metadata).not.toHaveProperty("rejoinMemberId");
      // 🛑 SIGN-IN, NOT /account: the join route issues no session before the
      // payment, so a first-time joiner comes back from Stripe with no session —
      // /account would bounce them to a sign-in page carrying no notice at all.
      // `/sign-in?joined=emailed` is the page that says their membership is set
      // up and that the email sets their password, the same landing a resumed
      // join uses.
      expect(created[0]!.success_url).toBe("https://x/sign-in?joined=emailed");
      const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, (res as { memberId: string }).memberId));
      expect(ms[0]!.status).toBe("pending");
    });
  });

  // ── The payment ────────────────────────────────────────────────────────────

  describe("the payment", () => {
    /** What the webhook would deliver for a Checkout Session the join flow marked. */
    const rejoinSettlement = (memberId: string, over: Record<string, unknown> = {}) =>
      ({
        kind: "activate_membership" as const,
        subscriptionId: "sub_new_tonight",
        customerId: "cus_new",
        memberId,
        tierId,
        rejoinMemberId: memberId,
        rejoinMarketingOptIn: false,
        ...over,
      });

    it("reinstates the record and makes them a member again", async () => {
      const id = await anArchivedPerson("pays@example.org");

      await stripe.applySettlement(rejoinSettlement(id));

      const m = await memberRow(id);
      expect(m!.filingState).toBe("member");
      expect(m!.archivedAt).toBeNull();
      expect(m!.archivedReason).toBeNull();
      const check = await import("../../src/services/membership-check.js");
      expect(await check.hasCurrentMembership(id)).toBe(true);
    });

    it("files an archived CONTACT who joins as a member, with the membership row", async () => {
      // A booking contact, archived (an erasure request logged), who never held
      // a membership: the reinstate files them back as a contact, and the row
      // the settlement writes makes them a member.
      const [c] = await db
        .insert(schema.members)
        .values({ email: "contact.joins@example.org", firstName: "Con", lastName: "Tact", filingState: "archived", archivedAt: new Date("2026-01-01"), marketingOptIn: false })
        .returning();

      await stripe.applySettlement(rejoinSettlement(c!.id));

      expect((await memberRow(c!.id))!.filingState).toBe("member");
      const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, c!.id));
      expect(ms.map((r) => r.status)).toEqual(["active"]);
    });

    it("puts them on the tier they just bought, not the one they left on", async () => {
      const id = await anArchivedPerson("upgraded@example.org");

      // They left as a student and came back as a full UK member. Without this
      // the membership row said one thing and the money said another.
      await stripe.applySettlement(rejoinSettlement(id));

      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms!.status).toBe("active");
      expect(ms!.tierId).toBe(tierId);
      expect(ms!.stripeSubscriptionId).toBe("sub_new_tonight");
    });

    it("🛑 does NOT bring the old consents back — the form is the only answer", async () => {
      const id = await anArchivedPerson("consent@example.org");

      await stripe.applySettlement(rejoinSettlement(id, { rejoinMarketingOptIn: false }));

      const m = await memberRow(id);
      // Archiving turned both off and kept no snapshot (§29). A filing state
      // changing is not a person agreeing to anything, and years may have
      // passed. Directory listing is not even asked on the join form, so it
      // stays off until they opt in from their account — a fresh consent with
      // its own date.
      expect(m!.directoryOptIn).toBe(false);
      expect(m!.marketingOptIn).toBe(false);
    });

    it("records the marketing tick they DID give as a fresh, dated consent", async () => {
      const id = await anArchivedPerson("ticked@example.org");

      await stripe.applySettlement(rejoinSettlement(id, { rejoinMarketingOptIn: true }));

      const m = await memberRow(id);
      expect(m!.marketingOptIn).toBe(true);
      expect(m!.marketingOptInSource).toBe("join:rejoin");
      expect(m!.marketingOptInAt).toBeInstanceOf(Date);
    });

    it("says in Activity that somebody rejoined, and does not read as a colleague's reinstate", async () => {
      const id = await anArchivedPerson("audited@example.org");

      await stripe.applySettlement(rejoinSettlement(id));

      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
      const entry = rows.find((r) => r.action === "member.rejoined");
      expect(entry).toBeTruthy();
      // No actor — a person did this with a card, not a member of staff — so
      // the name has to be on the row itself: `subject_id` is `on delete set
      // null`, and erasing them later would otherwise leave an entry saying
      // somebody rejoined and not who.
      expect(entry!.actorId).toBeNull();
      expect(entry!.subjectLabel).toBe("Arch Ived");
      // The tier by NAME. A UUID here is a lookup the office cannot do, and
      // this entry sits in the same list as `member.tier_changed`, which names
      // its tiers.
      expect((entry!.detail as { tier?: string }).tier).toBe("UK member");
      expect(rows.some((r) => r.action === "membership.archived_payment")).toBe(false);
    });

    it("lets them sign in afterwards, with the password they already had", async () => {
      const id = await anArchivedPerson("signin@example.org");

      // 🛑 Asserted BEFORE as well as after. "Sign-in works now" proves nothing
      // unless it was refused a moment earlier — that refusal is A1, and it is
      // the thing this whole feature had to work around.
      expect(await auth.findLoginMember("signin@example.org", PASSWORD)).toBeNull();

      await stripe.applySettlement(rejoinSettlement(id));

      const me = await auth.findLoginMember("signin@example.org", PASSWORD);
      expect(me?.id).toBe(id);
    });
  });

  // ── The old mandate ────────────────────────────────────────────────────────

  /**
   * 🛑 THE SECOND HALF OF THE BOUNDARY.
   *
   * `refuseIfArchived` refuses a late payment on a stale mandate BECAUSE the
   * person is archived. Rejoining un-archives them, so from that moment the
   * refusal is gone and the old, never-cancelled subscription's next invoice
   * would settle like any renewal — two mandates, two renewal dates, one
   * membership, and nothing anywhere saying so.
   *
   * Every test here is either "the old mandate stops" or "stopping it never
   * costs the member their rejoin".
   */
  describe("🛑 the old mandate a rejoin supersedes", () => {
    const rejoinSettlement = (memberId: string, over: Record<string, unknown> = {}) =>
      ({
        kind: "activate_membership" as const,
        subscriptionId: "sub_new_tonight",
        customerId: "cus_new",
        memberId,
        tierId,
        rejoinMemberId: memberId,
        rejoinMarketingOptIn: false,
        ...over,
      });

    const auditFor = async (memberId: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));

    /** Archived, and their old subscription is still live in Stripe. */
    async function withALiveOldMandate(email: string, subscriptionId = "sub_old_mandate") {
      const id = await anArchivedPerson(email, { subscriptionId });
      subs.set(subscriptionId, { status: "active" });
      return id;
    }

    it("cancels it, so the member is not billed on two mandates at once", async () => {
      const id = await withALiveOldMandate("two.mandates@example.org");

      await stripe.applySettlement(rejoinSettlement(id));

      expect(cancelled).toEqual(["sub_old_mandate"]);
      expect(subs.get("sub_old_mandate")!.status).toBe("canceled");
      // Named in Activity, under Payments, because a mandate ending is a real
      // thing that happened to somebody's billing.
      const entry = (await auditFor(id)).find((r) => r.action === "membership.old_mandate_cancelled");
      expect(entry).toBeTruthy();
      expect((entry!.detail as { subscriptionId?: string }).subscriptionId).toBe("sub_old_mandate");
      expect(entry!.actorId).toBeNull();
      expect(entry!.subjectLabel).toBe("Arch Ived");
    });

    it("🛑 never cancels the subscription they just bought", async () => {
      const id = await withALiveOldMandate("keeps.new@example.org");
      subs.set("sub_new_tonight", { status: "active" });

      await stripe.applySettlement(rejoinSettlement(id));

      // The one failure mode that would turn this fix into a worse bug than the
      // one it fixes: cancelling tonight's membership instead of the stale one.
      expect(cancelled).not.toContain("sub_new_tonight");
      expect(subs.get("sub_new_tonight")!.status).toBe("active");
      const check = await import("../../src/services/membership-check.js");
      expect(await check.hasCurrentMembership(id)).toBe(true);
    });

    it("🛑 BY THE ROUTE: after a rejoin the old mandate can no longer invoice anybody", async () => {
      const id = await withALiveOldMandate("replayed@example.org");

      await stripe.applySettlement(rejoinSettlement(id));

      // 🛑 THE ASSERTION THAT CARRIES THIS TEST IS THE STRIPE ONE, and it is
      // worth saying why, because the obvious version of this test proves
      // nothing. The harm is a CHARGE — Stripe collecting a second time — and
      // the only thing that prevents a charge is the mandate not existing. So
      // the state that matters is Stripe's.
      expect(subs.get("sub_old_mandate")!.status).toBe("canceled");

      // Below is defence in depth, deliberately kept but deliberately not
      // trusted: replaying the old mandate's invoice AFTER the rejoin. They are
      // not archived, so `refuseIfArchived` passes them, and it is the rejoin's
      // own write that moves the mandate's id off the row and leaves the invoice
      // addressing nothing. 🛑 THAT HOLDS WITHOUT THE CANCEL TOO (this half stays
      // green with the cancel removed), which is exactly why it is not allowed
      // to stand as the proof.
      const late = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_old_mandate",
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_after_rejoin",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

      expect(late.changed).toBe(0);
      // One membership, on the subscription they actually bought — not a second
      // one, and not the old mandate's id written back over tonight's.
      const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms.filter((r) => r.status === "active")).toHaveLength(1);
      expect(ms.find((r) => r.status === "active")!.stripeSubscriptionId).toBe("sub_new_tonight");
    });

    it("🛑 a rejoin still stands when Stripe refuses the cancel — and the mandate is NAMED", async () => {
      const id = await withALiveOldMandate("stripe.down@example.org");
      cancelRefusedWith.set("sub_old_mandate", new Error("Stripe is having a bad night"));

      await stripe.applySettlement(rejoinSettlement(id));

      // The member paid tonight and gets what they paid for. Refusing to
      // re-member somebody because our housekeeping call failed would punish
      // them for our bookkeeping.
      const m = await memberRow(id);
      expect(m!.filingState).toBe("member");
      const check = await import("../../src/services/membership-check.js");
      expect(await check.hasCurrentMembership(id)).toBe(true);
      // And it is not swallowed: the entry names the subscription, so somebody
      // can cancel it in the dashboard. Without the id it would be a worry
      // rather than a task.
      const entry = (await auditFor(id)).find((r) => r.action === "membership.old_mandate_not_cancelled");
      expect(entry).toBeTruthy();
      expect((entry!.detail as { subscriptionId?: string }).subscriptionId).toBe("sub_old_mandate");
      expect((entry!.detail as { error?: string }).error).toContain("bad night");
    });

    it("says nothing when the old subscription was already cancelled", async () => {
      const id = await withALiveOldMandate("already@example.org");
      subs.set("sub_old_mandate", { status: "canceled" });

      await stripe.applySettlement(rejoinSettlement(id));

      // The common case — mandates usually die of failed payments long before
      // the 24 months that archive somebody. Nothing to cancel is not news, and
      // an entry for it would fill Activity with an event that never happened.
      expect(cancelled).toEqual([]);
      const rows = await auditFor(id);
      expect(rows.some((r) => r.action.startsWith("membership.old_mandate"))).toBe(false);
      expect(rows.some((r) => r.action === "member.rejoined")).toBe(true);
    });

    it("does not report a failure when the id names nothing in Stripe at all", async () => {
      const id = await anArchivedPerson("vanished@example.org", { subscriptionId: "sub_long_gone" });
      // Deliberately NOT in `subs`: deleted years ago, or from before a key
      // change. `resource_missing` is nothing to do, not a job for the office.

      await stripe.applySettlement(rejoinSettlement(id));

      const rows = await auditFor(id);
      expect(rows.some((r) => r.action === "membership.old_mandate_not_cancelled")).toBe(false);
      expect((await memberRow(id))!.filingState).toBe("member");
    });

    it("a redelivered webhook does not file the same mandate twice, or call it a failure", async () => {
      const id = await withALiveOldMandate("redelivered@example.org");

      await stripe.applySettlement(rejoinSettlement(id));
      await stripe.applySettlement(rejoinSettlement(id));

      // The reason the cancel RETRIEVES first. Stripe refuses to cancel an
      // already-cancelled subscription, so a straight `cancel()` would fail on
      // the second delivery and file "still live — go and cancel it" about a
      // mandate that is not live. An alert that is sometimes wrong stops being
      // read.
      expect(cancelled).toEqual(["sub_old_mandate"]);
      const rows = await auditFor(id);
      expect(rows.filter((r) => r.action === "membership.old_mandate_cancelled")).toHaveLength(1);
      expect(rows.some((r) => r.action === "membership.old_mandate_not_cancelled")).toBe(false);
    });

    it("asks Stripe about the NEW subscription only, for a rejoiner who had no old one", async () => {
      // 🛑 "No mandate work happened" is asserted directly below, not as
      // `retrieved === []`: every activation asks Stripe about the subscription
      // it has just recorded, because that is where the renewal date, the card
      // and the paid first invoice are (`completeActivation`,
      // services/stripe.ts), rather than waiting on an invoice event that may
      // arrive first, late, or not at all. What must still be true is that the
      // OLD mandate rule found nothing to do.
      const id = await anArchivedPerson("no.mandate@example.org");

      await stripe.applySettlement(rejoinSettlement(id));

      expect(retrieved).toEqual(["sub_new_tonight"]);
      expect(cancelled).toEqual([]);
      const rows = await auditFor(id);
      expect(rows.some((r) => r.action.startsWith("membership.old_mandate"))).toBe(false);
      expect((await memberRow(id))!.filingState).toBe("member");
    });

    it("a first-time joiner has no old mandate, so nothing is cancelled", async () => {
      // A brand-new person, joining for the first time. Nothing of theirs
      // predates tonight, so the rule has nothing to act on and must not invent
      // something — an ordinary join is not a way to end anybody's membership.
      //
      // 🛑 NOT "this fires for rejoins only": the cancel happens at EVERY
      // activation that replaces an older subscription, rejoin or not, so an
      // ordinary join replacing an old mandate cancels it. That rule is held in
      // `mandate-lifecycle.integration.test.ts` alongside the archive and lapse
      // halves; what belongs here is only that the rejoin journey does not make
      // a first-time join do anything strange.
      const res = await membership.startJoin(null, joinInput("first.timer@example.org"), { baseUrl: "https://x" });
      const newId = (res as { memberId: string }).memberId;

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_new_tonight",
        customerId: "cus_new",
        memberId: newId,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      // 🛑 `cancelled`, NOT `retrieved`, and that is the whole of what this test
      // is about. An activation now asks Stripe about the subscription it just
      // recorded — the renewal date, the card and the paid first invoice all live
      // there (`completeActivation`) — so a retrieve is the ordinary case. What
      // must never happen to a first-time joiner is a CANCEL.
      expect(retrieved).toEqual(["sub_new_tonight"]);
      expect(cancelled).toEqual([]);
      const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, newId));
      expect(ms[0]!.status).toBe("active");
    });

    it("🛑 cancels NOTHING for a stale mandate that was refused rather than rejoined", async () => {
      const id = await withALiveOldMandate("still.archived@example.org");

      // The pre-rejoin case, untouched by all of the above: a late invoice on an
      // archived person is still refused, and refusing it must not quietly reach
      // into Stripe either. Nothing about this person has been decided yet.
      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_old_mandate",
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_late",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

      expect(cancelled).toEqual([]);
      expect((await memberRow(id))!.filingState).toBe("archived");
      expect((await auditFor(id)).some((r) => r.action === "membership.archived_payment")).toBe(true);
    });
  });

  // ── The boundary ───────────────────────────────────────────────────────────

  describe("🛑 the guard that must not blur", () => {
    it("still refuses a late payment on an OLD uncancelled subscription", async () => {
      const id = await anArchivedPerson("stale@example.org", { subscriptionId: "sub_old_mandate" });

      // The case the guard was built for: archived two years ago, mandate never
      // cancelled, and one late invoice away from being a member again. It has
      // no marker and can never have one — an invoice has no Checkout Session.
      const renew = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_old_mandate",
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_late",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });
      const resume = await stripe.applySettlement({ kind: "resume_membership", subscriptionId: "sub_old_mandate" });

      expect(renew.changed).toBe(0);
      expect(resume.changed).toBe(0);
      const m = await memberRow(id);
      expect(m!.filingState).toBe("archived");
      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms!.status).toBe("lapsed");
      const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
      expect(rows.some((r) => r.action === "membership.archived_payment")).toBe(true);
      expect(rows.some((r) => r.action === "member.rejoined")).toBe(false);
    });

    it("refuses an activation with NO marker, so the marker is load-bearing rather than decorative", async () => {
      const id = await anArchivedPerson("unmarked@example.org");

      // Identical to the rejoin in every respect except the one that says a
      // person deliberately started this tonight. If this ever passes, the
      // feature has become "any payment un-archives anybody".
      const res = await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_unmarked",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      expect(res.changed).toBe(0);
      expect((await memberRow(id))!.filingState).toBe("archived");
    });

    it("refuses a marker naming somebody other than the member the money is for", async () => {
      const paying = await anArchivedPerson("one@example.org");
      const other = await anArchivedPerson("two@example.org");

      const res = await stripe.applySettlement(rejoinSettlementFor(paying, other));

      expect(res.changed).toBe(0);
      expect((await memberRow(paying))!.filingState).toBe("archived");
      expect((await memberRow(other))!.filingState).toBe("archived");
    });

    it("refuses a marker on a subscription that already belongs to someone", async () => {
      const archived = await anArchivedPerson("claimant@example.org", { subscriptionId: "sub_taken" });
      const [holder] = await db.insert(schema.members).values({ email: "holder@example.org", firstName: "Hol", lastName: "Der" }).returning();
      await db.insert(schema.memberships).values({ memberId: holder!.id, tierId, status: "active", renewalType: "auto", stripeSubscriptionId: "sub_held" });

      // A genuine rejoin's subscription was created minutes ago and belongs to
      // no membership row, precisely because the join flow writes nothing
      // before the payment. One that is already somebody's is not a rejoin.
      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_held",
        customerId: "cus_x",
        memberId: archived,
        tierId,
        rejoinMemberId: archived,
        rejoinMarketingOptIn: false,
      });

      expect((await memberRow(archived))!.filingState).toBe("archived");
    });

    it("leaves an ordinary renewal working, which a guard that refused everything would too", async () => {
      const [m] = await db.insert(schema.members).values({ email: "renewing@example.org", firstName: "Ren", lastName: "Ewing" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "auto", stripeSubscriptionId: "sub_ok" });

      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_ok",
        currentPeriodEnd: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        invoiceId: "in_ok",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

      expect(res.changed).toBe(1);
    });
  });

  // The planner half of the boundary — that an invoice has nowhere to carry a
  // marker — is pure, so it lives in tests/unit/stripe.service.test.ts.

  /** A settlement whose money is `paying` but whose marker names `other`. */
  function rejoinSettlementFor(paying: string, other: string) {
    return {
      kind: "activate_membership" as const,
      subscriptionId: "sub_mismatch",
      customerId: "cus_x",
      memberId: paying,
      tierId,
      rejoinMemberId: other,
      rejoinMarketingOptIn: false,
    };
  }

  it("the staff reinstate still writes its own verb, not the rejoin one", async () => {
    const id = await anArchivedPerson("bystaff@example.org");
    const [staff] = await db.insert(schema.members).values({ email: "staff@example.org", firstName: "St", lastName: "Aff" }).returning();

    await archive.reinstateMember({ id: staff!.id, role: "superadmin" }, id);

    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
    expect(rows.some((r) => r.action === "member.reinstated")).toBe(true);
    expect(rows.some((r) => r.action === "member.rejoined")).toBe(false);
  });
});

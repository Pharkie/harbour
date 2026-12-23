import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { eq as drizzleEq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * The cut-over welcome send.
 *
 * 🛑 THE COHORT IS THE THING TO GET RIGHT, and it is not testable by reading.
 * Passwords do not migrate and `/forgot-password` refuses an account with no
 * credential, so a member left out of this send has no route into the new site
 * at all — and nothing tells them, because they simply never hear from the
 * Society. Every test below is about who is in the list and who is not.
 */
// Off (the suite's own state) unless a test needs an email to leave.
let emailLeaves = false;
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, sendEmail: async (msg: Parameters<typeof actual.sendEmail>[0]) => (emailLeaves ? ({ ok: true, id: "ses_test" } as const) : actual.sendEmail(msg)) };
});
const emailLeavesForThisTest = () => {
  emailLeaves = true;
  onTestFinished(() => void (emailLeaves = false));
};

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("welcome send (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let onboarding: typeof import("../../src/services/onboarding.js");
  let tokens: typeof import("../../src/services/password-reset.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    onboarding = await import("../../src/services/onboarding.js");
    tokens = await import("../../src/services/password-reset.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  let tierId: string;
  beforeEach(async () => {
    await resetDb();
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  let n = 0;
  const member = async (
    opts: {
      status?: "active" | "lapsed" | "cancelled";
      optIn?: boolean;
      deleted?: boolean;
      filingState?: "member" | "archived" | "contact";
    } = {},
  ): Promise<{ id: string; email: string }> => {
    n += 1;
    const email = `welcome${n}@example.org`;
    const [m] = await db
      .insert(schema.members)
      .values({
        firstName: `Welcome${n}`,
        lastName: "Test",
        email,
        marketingOptIn: opts.optIn ?? true,
        ...(opts.filingState ? { filingState: opts.filingState } : {}),
        ...(opts.deleted ? { deletedAt: new Date() } : {}),
      })
      .returning({ id: schema.members.id });
    if (opts.status) {
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: opts.status });
    }
    return { id: m!.id, email };
  };

  const emails = async (): Promise<string[]> => (await onboarding.collectWelcomeCandidates()).map((c) => c.email).sort();

  describe("who it reaches", () => {
    it("takes active members", async () => {
      const a = await member({ status: "active" });
      expect(await emails()).toEqual([a.email]);
    });

    it("🛑 takes a member who is opted OUT of marketing", async () => {
      // Why this is a system email rather than a campaign: most opted-out
      // members are so only because WordPress kept no record either way, and a
      // campaign would never give them the only key to their own account.
      const out = await member({ status: "active", optIn: false });
      expect(await emails()).toEqual([out.email]);
    });

    it("leaves out lapsed and cancelled members", async () => {
      const active = await member({ status: "active" });
      await member({ status: "lapsed" });
      await member({ status: "cancelled" });
      // A former member being told the Society has built them an account is a
      // renewal pitch wearing a service message's clothes.
      expect(await emails()).toEqual([active.email]);
    });

    it("leaves out somebody with no membership at all", async () => {
      await member({});
      expect(await emails()).toEqual([]);
    });

    it("leaves out an erased member", async () => {
      await member({ status: "active", deleted: true });
      expect(await emails()).toEqual([]);
    });

    it("leaves out an address that has bounced or complained", async () => {
      const good = await member({ status: "active" });
      const bad = await member({ status: "active" });
      await db.insert(schema.emailSuppressions).values({ email: bad.email, reason: "bounce" });
      // Mailing a known-dead address on the first day the sending domain is used
      // spends reputation the Society needs for the next twelve months.
      expect(await emails()).toEqual([good.email]);
    });

    it("counts a member with several membership rows once", async () => {
      // An active row alongside a lapsed one is ordinary (rejoin history); the
      // join would return them twice and mail them twice without the distinct.
      const a = await member({ status: "active" });
      await db.insert(schema.memberships).values({ memberId: a.id, tierId, status: "lapsed" });
      expect(await emails()).toEqual([a.email]);
    });
  });

  describe("sending twice", () => {
    it("skips anyone already sent, so an interrupted run resumes rather than repeating", async () => {
      const a = await member({ status: "active" });
      await db.insert(schema.memberCommunications).values({
        memberId: a.id,
        kind: onboarding.WELCOME_KIND,
        subject: "Welcome",
        channel: "email",
        sentBy: "system",
      });
      expect(await emails()).toEqual([]);
    });

    it("🛑 a welcome that went to the redirect address stops counting once the redirect is cleared", async () => {
      // A UAT run on the beta welcomed the tester's inbox, not the member, and
      // the member has no other way into the new site.
      const a = await member({ status: "active" });
      await db.insert(schema.memberCommunications).values({
        memberId: a.id,
        kind: onboarding.WELCOME_KIND,
        subject: "Welcome",
        channel: "email",
        sentBy: "system",
        redirectedTo: "tester@example.org",
      });
      const prior = process.env.EMAIL_REDIRECT_TO;
      try {
        process.env.EMAIL_REDIRECT_TO = "tester@example.org";
        expect(await emails(), "still redirected: a second welcome lands in the same inbox").toEqual([]);
        delete process.env.EMAIL_REDIRECT_TO;
        expect(await emails()).toEqual([a.email]);
      } finally {
        if (prior === undefined) delete process.env.EMAIL_REDIRECT_TO;
        else process.env.EMAIL_REDIRECT_TO = prior;
      }
    });

    it("reports rather than sends while email is dormant, and writes nothing", async () => {
      await member({ status: "active" });
      const result = await onboarding.runWelcomeSend();
      // The same dormancy gate as every other send. It must not mint tokens or
      // log rows for mail that never left.
      expect(result).toMatchObject({ emailLive: false, due: 1, sent: 0 });
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
      expect(await db.select().from(schema.memberCommunications)).toHaveLength(0);
    });
  });

  describe("the welcome token", () => {

    it("stores only a hash, and its purpose", async () => {
      const a = await member({ status: "active" });
      const path = (await tokens.issueWelcomeToken(a.id)).path;
      const raw = path.split("/").pop()!;
      const [row] = await db.select().from(schema.passwordResetTokens);
      expect(row!.purpose).toBe("welcome");
      expect(row!.id).not.toBe(raw);
      expect(row!.id).toMatch(/^[0-9a-f]{64}$/);
    });

    it("outlives a reset token by a long way — ninety days against an hour", async () => {
      const a = await member({ status: "active" });
      await tokens.issueWelcomeToken(a.id);
      const [row] = await db.select().from(schema.passwordResetTokens);
      const days = (row!.expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(89);
      expect(days).toBeLessThan(91);
    });

    it("answers every state with something the member can act on", async () => {
      const a = await member({ status: "active" });
      const raw = (await tokens.issueWelcomeToken(a.id)).path.split("/").pop()!;

      const live = await tokens.lookupResetToken(raw, ["welcome"]);
      expect(live.state).toBe("live");
      expect(live.member?.email).toBe(a.email);

      // 🛑 An expired token still NAMES its member. That is what makes the
      // recovery one button instead of a form, and a form that emails wherever
      // it is told is an enumeration oracle.
      await db.update(schema.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) });
      const expired = await tokens.lookupResetToken(raw, ["welcome"]);
      expect(expired.state).toBe("expired");
      expect(expired.member?.email).toBe(a.email);

      expect((await tokens.lookupResetToken("not-a-real-token", ["welcome"])).state).toBe("unknown");
    });

    it("sets a FIRST password, because a migrated member has none", async () => {
      const a = await member({ status: "active" });
      const raw = (await tokens.issueWelcomeToken(a.id)).path.split("/").pop()!;

      const outcome = await tokens.resetPassword(raw, "a-good-enough-password");
      expect(outcome).toMatchObject({ result: "ok", memberId: a.id, purpose: "welcome" });
      expect(await db.select().from(schema.authCredentials)).toHaveLength(1);

      // Single use.
      expect((await tokens.resetPassword(raw, "another-password")).result).toBe("invalid");
    });
  });

  /**
   * 🛑 THE FIELDS THE WIZARD SAVES LAND IN THE SHAPE THE DIRECTORY FILTERS ON.
   * `languageOptions()` builds the Languages facet from the stored strings, so a
   * free-text box would mint a one-member filter per spelling; a saved listing
   * is findable by every facet the wizard collects.
   */
  describe("a listing built by the wizard is findable", () => {
    let account: typeof import("../../src/services/account.js");
    let directory: typeof import("../../src/services/directory.js");
    let langs: typeof import("../../src/lib/languages.js");
    let opts: typeof import("../../src/lib/member-options.js");
    let work: typeof import("../../src/services/work-locations.js");

    beforeAll(async () => {
      account = await import("../../src/services/account.js");
      directory = await import("../../src/services/directory.js");
      langs = await import("../../src/lib/languages.js");
      opts = await import("../../src/lib/member-options.js");
      work = await import("../../src/services/work-locations.js");
    });

    /** Exactly what api/welcome/listing-about.ts writes for a member who ticked
     *  English and Turkish and typed "Galician" in the Other box. */
    const buildListing = async (id: string): Promise<void> => {
      const actor = { id, role: "member" } as never;
      // Somewhere to be found FIRST: updateOwnProfile refuses to list a member
      // with no published address and no practice address.
      await work.addWorkLocation(actor, id, {
        town: "London",
        postcode: "SW1A 1AA",
        accessFeatures: ["Step-free entrance"],
      });
      await account.updateOwnProfile(actor, {
        directoryOptIn: true,
        clientTypes: ["Individuals"],
        workTypes: ["Supervision"],
        registers: { registeredWith: [{ body: "UKCP" }, { body: "HCPC" }], memberOf: [{ body: "PINK" }] },
        areasOfExperience: ["Neurodivergence"],
        alsoTrainedIn: ["Person-centred"],
        specialistTrainings: ["Internal Family Systems (IFS)"],
        languages: langs.joinLanguages(["English", "Turkish"], "Galician"),
        settings: [opts.IN_PERSON],
      });
    };

    it("🛑 refuses to list somebody with nowhere to be found — which is why the flow asks in that order", async () => {
      const id = (await member({ status: "active" })).id;
      const actor = { id, role: "member" } as never;
      const r = await account.updateOwnProfile(actor, { directoryOptIn: true });
      // It reports rather than throws, and the flow reads that, so a member who
      // said yes is sent to the pages that fix it rather than silently unlisted.
      expect(r.ok).toBe(true);
      expect(r.ok && r.optInBlockedReason).toBeTruthy();
      const { entries } = await directory.listDirectory({});
      expect(entries.map((e) => e.id)).not.toContain(id);
    });

    it("is filterable by every facet the wizard collects", async () => {
      const id = (await member({ status: "active" })).id;
      await buildListing(id);

      for (const filters of [
        { languages: ["English"] },
        { languages: ["Turkish"] },
        { clientTypes: ["Individuals"] },
        { workTypes: ["Supervision"] },
        { registeredWith: ["UKCP", "HCPC"] },
        { memberOf: ["PINK"] },
        { areasOfExperience: ["Neurodivergence"] },
        { alsoTrainedIn: ["Person-centred"] },
        { specialistTrainings: ["Internal Family Systems (IFS)"] },
      ]) {
        const { entries } = await directory.listDirectory(filters);
        expect(entries.map((e) => e.id), `no match for ${JSON.stringify(filters)}`).toContain(id);
      }
    });

    /**
     * 🛑 THE MEMBER WITH NO PRACTICE ADDRESS, because they see people in their
     * own home, is asked about access too, and found by it. Walks what the step
     * posts: settings and useHome through `setUseHomeAddress`, the ticks through
     * `setHomeAccessFeatures`, the opt-in through `updateOwnProfile`, and NO work
     * location.
     */
    it("asks a home-only member about access, and makes them findable by it", async () => {
      const id = (await member({ status: "active" })).id;
      const actor = { id, role: "member" } as never;
      // Their own address, as the details step writes it.
      await db.update(schema.members).set({ postcode: "SW1A 1AA", town: "London" }).where(drizzleEq(schema.members.id, id));

      await work.setUseHomeAddress(actor, id, true);
      await work.setHomeAccessFeatures(actor, id, ["Step-free entrance", "Waiting room available"]);
      const listing = await account.updateOwnProfile(actor, { directoryOptIn: true, settings: [opts.IN_PERSON] });

      // A home postcode places somebody, so the opt-in is not refused and no
      // practice address is demanded of them.
      expect(listing.ok && listing.optInBlockedReason).toBeFalsy();
      expect((await work.listWorkLocations(id))).toHaveLength(0);

      const { entries } = await directory.listDirectory({ setting: [opts.IN_PERSON], access: ["Step-free entrance"] });
      expect(entries.map((e) => e.id)).toContain(id);
    });
  });

  /**
   * The way in that needs no email: a member who deletes the message, or is
   * right to distrust it, types the address of the site themselves.
   */
  describe("asking for a link without the email", () => {
    it("sends one to an active member", async () => {
      emailLeavesForThisTest();
      const a = await member({ status: "active" });
      await tokens.requestWelcomeLink(a.email, { baseUrl: "https://example.test" });
      const [row] = await db.select().from(schema.passwordResetTokens);
      expect(row?.memberId).toBe(a.id);
      expect(row?.purpose).toBe("welcome");
    });

    it("works for somebody who has NEVER had a password", async () => {
      emailLeavesForThisTest();
      // /forgot-password refuses an account with no credential, which is every
      // migrated member, so this is their self-service route.
      const a = await member({ status: "active" });
      expect(await db.select().from(schema.authCredentials)).toHaveLength(0);
      await tokens.requestWelcomeLink(a.email, { baseUrl: "https://example.test" });
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(1);
      expect(a.id).toBeTruthy();
    });

    it("is not an enumeration oracle — an unknown address writes nothing and throws nothing", async () => {
      await expect(tokens.requestWelcomeLink("nobody@example.org", { baseUrl: "https://example.test" })).resolves.toBeUndefined();
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });

    it("does not hand an account to a former member", async () => {
      const lapsed = await member({ status: "lapsed" });
      await tokens.requestWelcomeLink(lapsed.email, { baseUrl: "https://example.test" });
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });

    // 🛑 ARCHIVED + ACTIVE IS A REAL PAIR: the Stripe webhook sets the status
    // without consulting the filing state (services/membership-check.ts).
    // Archived and erased do not count, so the gate asks `hasCurrentMembership`.
    it("does not hand an account to an ARCHIVED member whose membership reads active", async () => {
      const filedAway = await member({ status: "active", filingState: "archived" });
      await tokens.requestWelcomeLink(filedAway.email, { baseUrl: "https://example.test" });
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });

    // An erased record is not a member either, however active its row reads.
    it("does not hand an account to an erased record", async () => {
      const erased = await member({ status: "active", deleted: true });
      await tokens.requestWelcomeLink(erased.email, { baseUrl: "https://example.test" });
      expect(await db.select().from(schema.passwordResetTokens)).toHaveLength(0);
    });
  });

  /**
   * 🛑 THE STEPS A MEMBER WALKS DEPEND ON THEIR ANSWER. Somebody who declines a
   * listing never sees 3a or 3b, so the rail must not count them and "next" must
   * not send them there.
   */
  describe("where next goes", () => {
    let steps: typeof import("../../src/lib/onboarding-steps.js");
    beforeAll(async () => {
      steps = await import("../../src/lib/onboarding-steps.js");
    });

    it("takes a yes into the listing steps", () => {
      expect(steps.nextOnboardingStep("listing", { listed: true })).toBe("listing-about");
      expect(steps.nextOnboardingStep("listing-about", { listed: true })).toBe("listing-where");
      expect(steps.nextOnboardingStep("listing-where", { listed: true })).toBe("done");
    });

    it("takes a no straight past them", () => {
      expect(steps.nextOnboardingStep("listing", { listed: false })).toBe("done");
    });

    it("counts only the steps that member will take", () => {
      // The count is the only thing telling them how much is left.
      expect(steps.onboardingStepsFor({ listed: true })).toHaveLength(7);
      expect(steps.onboardingStepsFor({ listed: false })).toHaveLength(5);
      expect(steps.onboardingStepsFor({ listed: false }).map((s) => s.key)).not.toContain("listing-about");
    });
  });

  describe("resuming", () => {
    const reachStep = (memberId: string, step: string) => db.insert(schema.memberOnboarding).values({ memberId, step });

    it("prompts on the account page until they finish or say not now", async () => {
      const a = await member({ status: "active" });
      await reachStep(a.id, "details");
      expect(await onboarding.shouldPromptOnboarding(a.id)).toBe(true);

      await db.update(schema.memberOnboarding).set({ step: "done", completedAt: new Date() }).where(drizzleEq(schema.memberOnboarding.memberId, a.id));
      expect(await onboarding.shouldPromptOnboarding(a.id)).toBe(false);
    });

    it("keeps finishing and putting it off apart — only one is a measure of the cut-over", async () => {
      const a = await member({ status: "active" });
      await reachStep(a.id, "welcome");
      await onboarding.dismissOnboarding(a.id);

      const state = await onboarding.getOnboardingState(a.id);
      expect(state?.dismissedAt).toBeInstanceOf(Date);
      expect(state?.completedAt).toBeNull();
      expect(await onboarding.shouldPromptOnboarding(a.id)).toBe(false);
    });
  });
});

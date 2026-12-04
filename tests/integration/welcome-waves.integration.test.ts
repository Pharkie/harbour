import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * THE CUT-OVER WELCOME GOES OUT IN WAVES (cut-over.md §6a).
 *
 * A hand-picked wave (`--only`) names every address it will not reach; a
 * numbered wave (`--limit`) takes the next members soonest renewal first, so
 * nobody's renewal reminder arrives before their welcome. Only the SES boundary
 * is faked.
 */

const sent: string[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[] }) => {
      sent.push(String(msg.to));
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const DAY = 86_400_000;

describe.skipIf(!hasDb)("the welcome's waves (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let onboarding: typeof import("../../src/services/onboarding.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    onboarding = await import("../../src/services/onboarding.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  const member = async (email: string, status: "active" | "lapsed", renewsInDays: number | null): Promise<void> => {
    const [m] = await db.insert(schema.members).values({ email, firstName: email.split("@")[0]!, lastName: "Test" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status,
      currentPeriodEnd: renewsInDays === null ? null : new Date(Date.now() + renewsInDays * DAY),
    });
  };

  it("--limit takes the soonest renewals first, and the next wave carries on from there", async () => {
    await member("late@example.org", "active", 200);
    await member("undated@example.org", "active", null);
    await member("soon@example.org", "active", 5);
    await member("middle@example.org", "active", 40);

    const dry = await onboarding.welcomeWave({});
    expect(dry.wave.map((c) => c.email)).toEqual(["soon@example.org", "middle@example.org", "late@example.org", "undated@example.org"]);

    expect(await onboarding.runWelcomeSend({ limit: 2 })).toMatchObject({ sent: 2 });
    expect(sent).toEqual(["soon@example.org", "middle@example.org"]);

    const next = await onboarding.welcomeWave({ limit: 2 });
    expect(next.wave.map((c) => c.email)).toEqual(["late@example.org", "undated@example.org"]);
  });

  it("--only sends to the listed members and names every address it will not reach", async () => {
    await member("picked@example.org", "active", 100);
    await member("other@example.org", "active", 1);
    await member("former@example.org", "lapsed", null);
    await member("done@example.org", "active", 50);
    await onboarding.runWelcomeSend({ only: ["done@example.org"] });
    sent.length = 0;

    const only = ["  Picked@Example.org", "former@example.org", "done@example.org", "nobody@example.org", ""];
    const { wave, misses } = await onboarding.welcomeWave({ only });
    expect(wave.map((c) => c.email)).toEqual(["picked@example.org"]);
    expect(misses).toEqual([
      { email: "former@example.org", reason: "not an active member" },
      { email: "done@example.org", reason: "already sent" },
      { email: "nobody@example.org", reason: "no such member" },
    ]);

    expect(await onboarding.runWelcomeSend({ only })).toMatchObject({ sent: 1 });
    expect(sent).toEqual(["picked@example.org"]);
  });

  it("--progress splits the sends into waves by the gap between them", () => {
    const at = (h: number): Date => new Date(Date.UTC(2026, 11, 1) + h * 3_600_000);
    const waves = onboarding.groupIntoWaves([
      { invitedAt: at(0), passwordSet: true, completed: true },
      { invitedAt: at(0.1), passwordSet: true, completed: false },
      { invitedAt: at(48), passwordSet: false, completed: false },
    ]);
    expect(waves).toEqual([
      { sentAt: at(0), invited: 2, passwordSet: 2, completed: 1 },
      { sentAt: at(48), invited: 1, passwordSet: 0, completed: 0 },
    ]);
  });
});

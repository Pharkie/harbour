import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * ANSWERING "ARE YOU STILL TRAINING?" FROM TWO SCREENS, AND LANDING IN THE RIGHT
 * ONE.
 *
 * `/account/student-status` mounts the wizard's own step (`StepTraining`), whose
 * form posts to `/api/welcome/training`. A hidden `returnTo`, honoured through
 * `safeNextPath`, brings a member who opened that page back to it rather than
 * into the annual round. The answer, the tier move and the recorded resume point
 * are identical either way; only the destination forks, and the refusals fork
 * with it.
 */
const hasDb = await testDbAvailable();

const DAY = 86_400_000;

describe.skipIf(!hasDb)("the training step's return path (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/welcome/training.js");
  let membership: typeof import("../../src/services/membership.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/welcome/training.js");
    membership = await import("../../src/services/membership.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  let studentTier: string;
  beforeEach(async () => {
    await resetDb();
    const [student] = await db
      .insert(schema.membershipTiers)
      // `asksStillTraining` is the column that decides who is asked, not the slug.
      .values({ slug: "student", name: "Student member", pricePennies: 3500, currency: "gbp", billingInterval: "year", asksStillTraining: true })
      .returning({ id: schema.membershipTiers.id });
    studentTier = student!.id;
    // Somewhere to finish TO. Without a billable non-training tier `check.options`
    // is empty, the step does not offer "No, I've finished" at all, and the
    // refusal under test would be a different one (`no-tier`).
    await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, currency: "gbp", billingInterval: "year", asksStillTraining: false });
  });

  let n = 0;
  /** A student whose renewal is close enough for the question to be due. */
  const student = async (): Promise<string> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: `Trainee${n}`, lastName: "Test", email: `trainee${n}@example.org` })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: studentTier,
      status: "active",
      renewalType: "manual",
      startedAt: new Date(Date.now() - 335 * DAY),
      // 20 days: inside MEMBERSHIP_MANUAL_OFFSETS' 30, so `getStudentCheck`
      // reports the question as applicable.
      currentPeriodEnd: new Date(Date.now() + 20 * DAY),
    });
    return m!.id;
  };

  /** Post the step's form. `returnTo` omitted = the wizard's own mount.
   *  A minimal Astro APIContext — the route uses only these three. */
  const answer = (memberId: string, fields: Record<string, string>): Promise<Response> => {
    const body = new FormData();
    body.set("mode", "renew");
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return route.POST({
      request: new Request("http://localhost/api/welcome/training", { method: "POST", body }),
      locals: { actor: { id: memberId, role: "member" } },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };

  const where = async (res: Response): Promise<string> => res.headers.get("location") ?? "";

  it("from the WIZARD, an answer carries the member on to their next step", async () => {
    const id = await student();

    const to = await where(await answer(id, { still_training: "yes" }));

    // The round, not this step: `nextWizardHref` re-reads the shape after the
    // answer, so the exact step depends on what their answer just created. What
    // must be true is that they are still walking it.
    expect(to, "no returnTo means the wizard's own mount, unchanged").toMatch(/^\/renew\//);
    expect(to).not.toMatch(/\/training/);
  });

  it("🛑 from the ACCOUNT PAGE, the same answer brings the member back to it", async () => {
    const id = await student();

    const to = await where(await answer(id, { still_training: "yes", return_to: "/account/student-status" }));

    expect(to).toBe("/account/student-status");
    // And the answer really was recorded: the destination is the only thing
    // that changes.
    const [row] = await db.select({ answered: schema.memberships.studentCheckAnsweredAt, still: schema.memberships.studentStillTraining }).from(schema.memberships).where(eq(schema.memberships.memberId, id));
    expect(row!.answered).not.toBeNull();
    expect(row!.still).toBe(true);
  });

  it("🛑 and a refusal comes back to the page that asked, not into the round", async () => {
    const id = await student();

    // "No, I've finished" with no destination. The step's own script marks the
    // destination radios `required` so a browser will not post this, but the
    // server's refusal is what a scripting-off member meets.
    const to = await where(await answer(id, { still_training: "no", return_to: "/account/student-status" }));

    expect(to).toBe("/account/student-status?error=pick-tier");
    // The same refusal inside the wizard still names the wizard's step.
    const inWizard = await where(await answer(id, { still_training: "no" }));
    expect(inWizard).toBe("/renew/step/training?error=pick-tier");
  });

  it("🛑 refuses to be an open redirect", async () => {
    const id = await student();

    // `safeNextPath` takes site-root-relative paths and nothing else. Each of
    // these falls back to the wizard step, which is where the member would have
    // gone before the field existed.
    for (const hostile of ["https://evil.example/steal", "//evil.example/steal", "evil.example"]) {
      const to = await where(await answer(id, { still_training: "yes", return_to: hostile }));
      expect(to, `${hostile} must not be honoured`).toMatch(/^\/renew\//);
    }
  });

  it("moves the member's tier from the account page exactly as it does in the round", async () => {
    // The account page posts to the wizard's route, so the tier move happens
    // there too, and a member who finished is not renewed at the student rate.
    const id = await student();

    const to = await where(await answer(id, { still_training: "no", next_tier: "uk-member", return_to: "/account/student-status" }));

    expect(to).toBe("/account/student-status");

    // 🛑 THE MEMBERSHIP ROW, NOT `getStudentCheck`. Once the move has happened
    // the member is on a tier that does not ask the question, so that function
    // correctly answers with nothing at all — reading `currentTier` from it here
    // would assert null whether the move worked or not. The step itself has the
    // same problem and solves it with `ownStudentAnswer`, which is what its
    // "revisitable after the move" comment is about.
    const [row] = await db
      .select({ tier: schema.membershipTiers.name })
      .from(schema.memberships)
      .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
      .where(eq(schema.memberships.memberId, id));
    expect(row!.tier, "the move happens wherever the answer is given").toBe("UK member");

    const answered = await membership.ownStudentAnswer(id);
    expect(answered?.stillTraining).toBe(false);
    expect(answered?.currentTier, "and the step can still show them what they told us").toBe("UK member");
  });
});

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * FINDING A8 — THE SURVEY ROUTE ACCEPTED EVERY POST.
 *
 * 🛑 `equality_responses` HAS NO KEY TO CONFLICT ON, BY DESIGN. The answers carry
 * no member id (§79), so the answer row is a plain INSERT and there is
 * nothing an upsert could match — which means the only thing standing between a
 * stale tab and a second row is the route refusing to write one. It did not ask.
 * `StepDone` drew the survey only while `shouldAskEquality` was true and the
 * route asked nothing at all, so a skip followed by three empty sends left THREE
 * all-NULL rows and the recorded skip overwritten to `responded`.
 *
 * 🛑 AND IT MATTERS BECAUSE OF WHAT THE TABLE IS FOR. This is the one dataset the
 * Society may publish from, and `equalityAggregate` divides responses by people
 * asked: rows nobody submitted move a number about the membership's composition,
 * and every question in them counts as "not answered".
 *
 * These go through the ROUTE, because the route is where the defect was — the
 * service functions were each behaving exactly as documented.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the equality survey is answered once a cycle (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/welcome/equality.js");
  let service: typeof import("../../src/services/equality-monitoring.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/welcome/equality.js");
    service = await import("../../src/services/equality-monitoring.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    // Switched on: a reset row is a fresh install's, and a fresh install has the
    // survey off until the trustees settle it.
    await db.update(schema.appSettings).set({ equalitySurveyEnabled: true });
    const [m] = await db
      .insert(schema.members)
      .values({ email: "survey@example.org", firstName: "Sula", lastName: "Survey" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  /** A minimal Astro APIContext. The route only ever uses these three. */
  const post = (body: FormData): Promise<Response> =>
    route.POST({
      request: new Request("http://localhost/api/welcome/equality", { method: "POST", body }),
      locals: { member: { id: memberId }, actor: { id: memberId, role: "member" } },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  const answered = (fields: Record<string, string> = {}): FormData => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  const skip = (): FormData => {
    const f = new FormData();
    f.set("action", "skip");
    return f;
  };

  const rows = async (): Promise<unknown[]> => db.select().from(schema.equalityResponses);
  const promptState = async (): Promise<string | undefined> => {
    const [row] = await db.select({ state: schema.equalityPrompts.state }).from(schema.equalityPrompts);
    return row?.state;
  };

  it("records one answer, once", async () => {
    await post(answered({ ageBand: "35-44" }));
    expect(await rows()).toHaveLength(1);
    expect(await promptState()).toBe("responded");
  });

  it("🛑 while the survey is switched off, nobody is asked and a send stores nothing", async () => {
    await db.update(schema.appSettings).set({ equalitySurveyEnabled: false });
    expect(await service.shouldAskEquality(memberId), "the wizard draws no survey page").toBe(false);
    await post(answered({ ageBand: "35-44" }));
    expect(await rows()).toHaveLength(0);
    expect(await promptState(), "not even a record that they were asked").toBeUndefined();
  });

  it("🛑 a second send after an answer writes nothing", async () => {
    await post(answered({ ageBand: "35-44" }));
    await post(answered({ ageBand: "45-54" }));
    await post(answered({ ageBand: "55-64" }));
    expect(await rows(), "a stale tab, a double press, or a hand-made POST").toHaveLength(1);
  });

  it("🛑 a skip then three empty sends", async () => {
    await post(skip());
    await post(answered());
    await post(answered());
    await post(answered());
    // Before A8: three all-NULL rows, and the skip rewritten to `responded`.
    expect(await rows(), "an empty send is not a response").toHaveLength(0);
    expect(await promptState(), "the decision they actually made stands").toBe("skipped");
  });

  it("🛑 an empty send from somebody who has NOT skipped is recorded as the skip it is", async () => {
    // Every question is optional, so "Send my answers" with nothing ticked is a
    // real press with nothing in it. Storing it would be a row of seven NULLs
    // that `equalityAggregate` counts as a response.
    await post(answered());
    expect(await rows()).toHaveLength(0);
    expect(await promptState()).toBe("skipped");
    expect(await service.shouldAskEquality(memberId), "and they are not asked again this cycle").toBe(false);
  });

  it("🛑 a describe box with no answer beside it is still empty", async () => {
    // `submitEqualityResponse` nulls a describe field whose own question is
    // unanswered, so text alone would have produced the same all-NULL row.
    await post(answered({ genderDescribe: "  " }));
    expect(await rows()).toHaveLength(0);
  });

  it("a skip after an answer does not overwrite the answer's record", async () => {
    await post(answered({ ageBand: "35-44" }));
    await post(skip());
    expect(await promptState()).toBe("responded");
    expect(await rows()).toHaveLength(1);
  });

  it("🛑 two presses while the shuffle holds the table store one answer", async () => {
    let presses: Promise<Response[]> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`lock table equality_responses in exclusive mode`);
      presses = Promise.all([post(answered({ ageBand: "35-44" })), post(answered({ ageBand: "35-44" }))]);
      await new Promise((done) => setTimeout(done, 500));
    });
    await presses;
    expect(await rows()).toHaveLength(1);
    expect(await promptState()).toBe("responded");
  });

  it("gives up the shuffle after 5 seconds when the table stays locked, and keeps every answer", async () => {
    await post(answered({ ageBand: "35-44" }));
    let shuffle: Promise<unknown> | undefined;
    const began = Date.now();
    await db.transaction(async (tx) => {
      await tx.execute(sql`lock table equality_responses in exclusive mode`);
      shuffle = service.shuffleEqualityResponses().catch((e: unknown) => e);
      await shuffle;
    });
    expect(String((await shuffle as { cause?: unknown }).cause ?? await shuffle)).toMatch(/lock timeout/);
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(await rows()).toHaveLength(1);
  }, 30_000);
});

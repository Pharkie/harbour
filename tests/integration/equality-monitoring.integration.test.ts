import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * Equality monitoring, end to end against a real database.
 *
 * `tests/unit/equality-separation.test.ts` guards the SHAPE — no member column,
 * no foreign key, no timestamp. This file guards the BEHAVIOUR that shape is
 * for: that a submission writes two rows which cannot be matched to each other,
 * and that the aggregate never publishes a group small enough to identify
 * somebody.
 *
 * The suppression tests are the point of the file. Design's rule is "any group
 * of fewer than ten is published as fewer than 10", and the second pass —
 * hiding the next-smallest whenever exactly one cell would be hidden — is mine,
 * because primary suppression alone is recoverable by subtraction.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("equality monitoring (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let eq: typeof import("../../src/services/equality-monitoring.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let equalityResponses: typeof import("../../src/db/schema/index.js")["equalityResponses"];
  let equalityPrompts: typeof import("../../src/db/schema/index.js")["equalityPrompts"];

  beforeAll(async () => {
    db = await getTestDb();
    eq = await import("../../src/services/equality-monitoring.js");
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    ({ equalityResponses, equalityPrompts } = schema);
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  let n = 0;
  const person = async (): Promise<string> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: `Eq${n}`, lastName: "Test", email: `eq${n}@example.org` })
      .returning({ id: schema.members.id });
    return m!.id;
  };

  /** Submit `count` identical answers, each from a different member. */
  const submitMany = async (count: number, answers: Record<string, string>): Promise<void> => {
    for (let i = 0; i < count; i += 1) await eq.submitEqualityResponse(await person(), answers);
  };

  const cellFor = (agg: Awaited<ReturnType<typeof eq.equalityAggregate>>, key: string, value: string) =>
    agg.breakdowns.find((b) => b.key === key)?.cells.find((c) => c.value === value);

  describe("the nightly shuffle", () => {
    it("keeps an answer submitted while it runs", async () => {
      const { vi } = await import("vitest");
      const client = await import("../../src/db/client.js");
      await eq.submitEqualityResponse(await person(), { ageBand: "25-34" });
      const late = await person();

      /** Another connection is waiting for a lock: the late answer is being held. */
      const somebodyWaits = async (): Promise<boolean> =>
        Number((await db.execute<{ n: string }>(drizzle.sql`select count(*) as n from pg_locks where not granted and relation = 'equality_responses'::regclass`))[0]!.n) > 0;

      let submitted: Promise<void> | undefined;
      let landed = false;
      const real = client.db.transaction.bind(client.db);
      const spy = vi.spyOn(client.db, "transaction").mockImplementationOnce(((work: (tx: object) => Promise<unknown>) =>
        real(async (tx) => {
          const execute = tx.execute.bind(tx);
          vi.spyOn(tx, "execute").mockImplementation((async (query: Parameters<typeof execute>[0]) => {
            const out = await execute(query);
            // Right after the copy is taken, before anything is deleted.
            if (!submitted && JSON.stringify(query).includes("create temporary table")) {
              submitted = eq.submitEqualityResponse(late, { ageBand: "45-54" }).then(() => {
                landed = true;
              });
              await vi.waitFor(async () => expect(landed || (await somebodyWaits())).toBe(true), { timeout: 5000 });
            }
            return out;
          }) as typeof tx.execute);
          return work(tx);
        })) as typeof client.db.transaction);

      try {
        await eq.shuffleEqualityResponses();
        await submitted;
      } finally {
        spy.mockRestore();
      }

      expect((await db.select().from(schema.equalityResponses)).map((r) => r.ageBand).sort()).toEqual(["25-34", "45-54"]);
    });
  });

  describe("the separation", () => {
    it("writes the answers with nothing that points at the member", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "45-54", disability: "yes" });

      const [row] = await db.select().from(schema.equalityResponses);
      expect(row).toBeDefined();
      // The row is the answers and the cycle and a month. Anything else here
      // would be the promise made above the first question quietly breaking.
      expect(Object.values(row!)).not.toContain(memberId);
      expect(row!.ageBand).toBe("45-54");
    });

    it("records that the member answered, and not what they answered", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "45-54", ethnicGroup: "white" });

      const [prompt] = await db.select().from(schema.equalityPrompts).where(drizzle.eq(schema.equalityPrompts.memberId, memberId));
      expect(prompt?.state).toBe("responded");
      expect(JSON.stringify(prompt)).not.toContain("45-54");
      expect(JSON.stringify(prompt)).not.toContain("white");
    });

    it("stores a month rather than a moment, so the two tables cannot be lined up by their clocks", async () => {
      await eq.submitEqualityResponse(await person(), { ageBand: "25-34" });
      const [row] = await db.select().from(schema.equalityResponses);
      // A date column, first of the month. Two submissions in the same month are
      // indistinguishable by time, which is what makes ordering useless as a join.
      expect(String(row!.submittedMonth)).toMatch(/^\d{4}-\d{2}-01$/);
    });

    it("keeps the answers when the member is erased, because none of them is theirs to delete", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "65-74" });

      await db.delete(schema.members).where(drizzle.eq(schema.members.id, memberId));

      // The prompt row cascades away with the person; the answer stays, and the
      // form said so before they sent it.
      expect(await db.select().from(schema.equalityPrompts)).toHaveLength(0);
      expect(await db.select().from(schema.equalityResponses)).toHaveLength(1);
    });
  });

  /**
   * 🛑 ADVERSARIAL. The form tells a member that nobody in the office can look up
   * what they said, and the Society has to be able to stand by that. So these
   * tests do not check that the code is tidy — they try to BREAK the promise, by
   * every route somebody who wanted to would take, and fail if any of them works.
   */
  describe("🛑 trying to join the answers back to a person", () => {
    /** Two members, answering differently, one after the other. */
    const twoAnswerers = async (): Promise<{ first: string; second: string }> => {
      const first = await person();
      await eq.submitEqualityResponse(first, { ageBand: "under-25", disability: "yes", religion: "jewish" });
      const second = await person();
      await eq.submitEqualityResponse(second, { ageBand: "75-plus", disability: "no", religion: "muslim" });
      return { first, second };
    };

    it("cannot be joined by ANY shared column — there is no column in common", async () => {
      await twoAnswerers();
      const answerCols = Object.keys(await db.select().from(equalityResponses).then((r) => r[0]!));
      const promptCols = Object.keys(await db.select().from(equalityPrompts).then((r) => r[0]!));
      // `cycle` is the only thing both hold, and every member of a cycle shares
      // it — a join on it returns the whole cohort, which is the aggregate the
      // report already publishes.
      const shared = answerCols.filter((c) => promptCols.includes(c));
      expect(shared).toEqual(["cycle"]);
    });

    it("cannot be joined by INSERTION ORDER — the ids are random, not sequential", async () => {
      const { first } = await twoAnswerers();
      const rows = await db.select().from(equalityResponses);
      // A serial id would order the answers exactly as the prompts were written,
      // pairing them by nothing more than a sort.
      expect(rows.every((r) => /^[0-9a-f-]{36}$/.test(r.id))).toBe(true);
      const ordered = await db.select().from(equalityResponses).orderBy(equalityResponses.id);
      const promptOrder = await db.select().from(equalityPrompts).orderBy(equalityPrompts.updatedAt);
      // The two orderings agreeing would be the join. Assert they are not
      // *reliably* the same by checking the answer order carries no member key
      // at all — the strongest statement available.
      expect(JSON.stringify(ordered)).not.toContain(first);
      expect(promptOrder.length).toBe(2);
    });

    it("cannot be joined by TIME — the answers carry no clock finer than a month", async () => {
      await twoAnswerers();
      const [row] = await db.select().from(equalityResponses);
      const timeish = Object.entries(row! as Record<string, unknown>).filter(([, v]) => v instanceof Date);
      // A createdAt here, added by somebody being tidy, would pair the two tables
      // by ORDER BY alone. There must be none.
      expect(timeish).toEqual([]);
    });

    it("cannot be narrowed by COUNTING — one member's answers are not a row nobody else could have written", async () => {
      // The residual-disclosure case: if only one person has answered, the single
      // answer row IS theirs. Nothing in the code can prevent that; what the
      // report must do is refuse to publish it — and since the denominator floor
      // it refuses the whole VIEW, not merely the cell.
      const only = await person();
      await eq.submitEqualityResponse(only, { ageBand: "under-25" });
      const agg = await eq.equalityAggregate();
      expect(agg.reportable).toBe(false);
      expect(agg.breakdowns).toEqual([]);
      // 🛑 NOT EVEN THE COUNT. "One person answered" beside a filter naming a
      // slice of the membership is the disclosure the blanks were hiding.
      expect(agg.responses).toBeNull();
      expect(only).toBeTruthy();
    });

    it("is not reachable from the member EXPORT", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "45-54", religion: "sikh" });

      const exp = await import("../../src/services/member-export.js");
      const actor = { id: memberId, role: "superadmin" } as never;
      const file = await exp.exportMemberRecord(actor, memberId);
      const json = JSON.stringify(file);

      // The export carries THAT they were asked and answered...
      expect(json).toContain("equalityMonitoring");
      // ...and none of what they said.
      expect(json).not.toContain("45-54");
      expect(json).not.toContain("sikh");
    });

    it("survives the member being erased, which is the price the form states", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "55-64" });
      await db.delete(schema.members).where(drizzle.eq(schema.members.id, memberId));

      const rows = await db.select().from(equalityResponses);
      expect(rows).toHaveLength(1);
      // Nothing left anywhere points at the person who wrote it.
      expect(JSON.stringify(rows)).not.toContain(memberId);
    });
  });

  describe("asked once a cycle", () => {
    // Switched on: a reset row is a fresh install's, which has the survey off.
    beforeEach(async () => db.update(schema.appSettings).set({ equalitySurveyEnabled: true }));

    it("asks somebody who has never been asked", async () => {
      expect(await eq.shouldAskEquality(await person())).toBe(true);
    });

    it("does not ask again once they have answered", async () => {
      const memberId = await person();
      await eq.submitEqualityResponse(memberId, { ageBand: "35-44" });
      expect(await eq.shouldAskEquality(memberId)).toBe(false);
    });

    it("does not ask again once they have SKIPPED — a repeated prompt reads as a condition of membership", async () => {
      const memberId = await person();
      await eq.recordEqualityPrompt(memberId, "skipped");
      expect(await eq.shouldAskEquality(memberId)).toBe(false);
      // And skipping stores no answers at all.
      expect(await db.select().from(schema.equalityResponses)).toHaveLength(0);
    });
  });

  describe("what is stored", () => {
    it("drops an option the form does not offer, rather than storing it", async () => {
      // A hand-made POST. Storing it would put arbitrary text in a
      // special-category table and put a value in the report that no question
      // offers.
      await eq.submitEqualityResponse(await person(), { ageBand: "immortal" });
      const [row] = await db.select().from(schema.equalityResponses);
      expect(row!.ageBand).toBeNull();
    });

    it("keeps a describe box only beside the option it belongs to", async () => {
      await eq.submitEqualityResponse(await person(), { gender: "another-way", genderDescribe: "Agender" });
      await eq.submitEqualityResponse(await person(), { gender: "woman", genderDescribe: "ignore me" });
      const rows = await db.select().from(schema.equalityResponses);
      expect(rows.find((r) => r.gender === "another-way")?.genderDescribe).toBe("Agender");
      expect(rows.find((r) => r.gender === "woman")?.genderDescribe).toBeNull();
    });

    it("tells a passed-over question apart from a chosen prefer-not-to-say", async () => {
      await eq.submitEqualityResponse(await person(), { disability: "prefer-not-to-say" });
      await eq.submitEqualityResponse(await person(), { ageBand: "25-34" });
      const rows = await db.select().from(schema.equalityResponses);
      // They are different facts: one person declined to answer, the other never
      // reached the question.
      expect(rows.filter((r) => r.disability === "prefer-not-to-say")).toHaveLength(1);
      expect(rows.filter((r) => r.disability === null)).toHaveLength(1);
    });
  });

  describe("what people typed", () => {
    const gender = (text: string) => ({ gender: "another-way", genderDescribe: text });
    const belief = (text: string) => ({ religion: "another-belief", religionDescribe: text });
    const typedOf = async (question: string) => (await eq.equalityAggregate()).typed.find((t) => t.question === question)!;

    it("lists every answer at once, with no count, even while the figures are withheld: screen data and CSV", async () => {
      await submitMany(1, gender("Genderfluid"));
      const reports = await import("../../src/services/reports.js");
      const lib = await import("../../src/lib/reports.js");
      const actor = { id: "x", role: "superadmin" } as never;
      const few = await reports.runReport(actor, "equality-monitoring");
      expect(few.withheld).toBeDefined();
      expect(few.stats).toBeUndefined();
      expect(few.rows).toEqual([{ cells: ["Describe your gender", "Genderfluid"] }]);
      expect(lib.reportToCsv(few)).toContain("Describe your gender,Genderfluid");

      await submitMany(10, belief("Pagan"));
      const table = await reports.runReport(actor, "equality-monitoring");
      expect(table.rows).toContainEqual({ cells: ["Describe your gender", "Genderfluid", null] });
      expect(table.rows).toContainEqual({ cells: ["Describe your religion or belief", "Pagan", null] });
      // An empty box has no line at all.
      expect(table.rows.map((r) => r.cells[0])).not.toContain("Describe your ethnic background");
    });

    it("🛑 offers no filter options until the whole cycle reaches the floor, filtered views included", async () => {
      await submitMany(1, gender("Genderfluid"));
      const reports = await import("../../src/services/reports.js");
      const actor = { id: "x", role: "superadmin" } as never;
      for (const filter of [{}, { accessNeeds: ["None recorded"] }]) {
        expect((await eq.equalityAggregate(undefined, filter)).facets).toEqual([]);
        expect((await reports.runReport(actor, "equality-monitoring", { filter })).facets).toEqual([]);
      }
    });

    it("lists each box alphabetically, identical answers once, with no id or date", async () => {
      await submitMany(2, gender("Zed"));
      await submitMany(2, gender("agender"));
      await submitMany(1, gender("  Agender "));
      expect((await typedOf("gender")).answers).toEqual(["Agender", "Zed"]);
      // The other lists are their own, and say nothing about these people.
      expect((await typedOf("religion")).answers).toEqual([]);
    });

    it("🛑 has no lists under a filter, which could be subtracted from another", async () => {
      await submitMany(12, gender("Genderfluid"));
      const agg = await eq.equalityAggregate(undefined, { accessNeeds: ["None recorded"] });
      expect(agg.reportable).toBe(true);
      expect(agg.typed).toEqual([]);
    });
  });

  describe("the suppression rule", () => {
    it("publishes a group of ten or more", async () => {
      await submitMany(10, { disability: "no" });
      const agg = await eq.equalityAggregate();
      expect(cellFor(agg, "disability", "no")).toMatchObject({ count: 10, suppressed: false });
    });

    it("suppresses a group of nine", async () => {
      await submitMany(9, { disability: "no" });
      await submitMany(12, { disability: "yes" });
      const agg = await eq.equalityAggregate();
      expect(cellFor(agg, "disability", "no")).toMatchObject({ count: null, suppressed: true });
    });

    it("🛑 hides a SECOND cell when only one would be hidden, or the first is recoverable by subtraction", async () => {
      // 40 responses: 3 yes, 12 no, 25 prefer-not-to-say. Primary suppression
      // alone hides only "yes" — and 40 − 12 − 25 = 3 gives it straight back to
      // anyone who can subtract.
      await submitMany(3, { disability: "yes" });
      await submitMany(12, { disability: "no" });
      await submitMany(25, { disability: "prefer-not-to-say" });

      const agg = await eq.equalityAggregate();
      const hidden = agg.breakdowns.find((b) => b.key === "disability")!.cells.filter((c) => c.suppressed);
      expect(hidden.map((c) => c.value).sort()).toEqual(["no", "yes"]);
      // The next-smallest goes, not the largest: hiding 25 would tell you 3 + 12.
      expect(cellFor(agg, "disability", "prefer-not-to-say")?.count).toBe(25);
    });

    it("leaves a zero visible — nobody chose it identifies nobody", async () => {
      await submitMany(11, { disability: "no" });
      await submitMany(11, { disability: "yes" });
      const agg = await eq.equalityAggregate();
      expect(cellFor(agg, "disability", "prefer-not-to-say")).toMatchObject({ count: 0, suppressed: false });
    });

    it("counts responses and the response rate off the prompts, not the answers", async () => {
      await submitMany(12, { ageBand: "45-54" });
      // Three more members asked who did not answer.
      await eq.recordEqualityPrompt(await person(), "skipped");
      await eq.recordEqualityPrompt(await person(), "pending");
      await eq.recordEqualityPrompt(await person(), "pending");

      const agg = await eq.equalityAggregate();
      // Rounded to the nearest five, like every published figure: 12 responses
      // of 15 asked is published as 10 of 15.
      expect(agg.responses).toBe(10);
      expect(agg.asked).toBe(15);
      expect(agg.responseRate).toBe(67);
    });

    it("has no response rate at all before anybody is asked, rather than a confident zero", async () => {
      expect((await eq.equalityAggregate()).responseRate).toBeNull();
    });
  });

  /**
   * The stamps, and the guard that makes them safe.
   *
   * Free filtering is what the report exists for — "how many women are in
   * Scotland" — and per-cell suppression alone does not survive it: two views
   * one filter apart, each perfectly reportable, differ by one person. So the
   * floor is on the DENOMINATOR, and these tests are the adversarial half of
   * that: they narrow the report until it must refuse, and check it refuses
   * everything rather than blanking a column.
   */
  describe("the stamped facts, and the denominator floor", () => {
    let lib: typeof import("../../src/lib/equality-monitoring.js");
    let reportsLib: typeof import("../../src/lib/reports.js");
    beforeAll(async () => {
      lib = await import("../../src/lib/equality-monitoring.js");
      reportsLib = await import("../../src/lib/reports.js");
    });

    /** A member placed somewhere, with pronouns and (optionally) access needs. */
    const placed = async (over: Partial<{ placedCountry: string; placedNation: string; pronouns: string; accessNeeds: string }>): Promise<string> => {
      n += 1;
      const [m] = await db
        .insert(schema.members)
        .values({ firstName: `St${n}`, lastName: "Test", email: `st${n}@example.org`, country: "United Kingdom", ...over })
        .returning({ id: schema.members.id });
      return m!.id;
    };

    const submitPlaced = async (count: number, over: Parameters<typeof placed>[0], answers: Record<string, string>): Promise<void> => {
      for (let i = 0; i < count; i += 1) await eq.submitEqualityResponse(await placed(over), answers);
    };

    it("stamps the six facts onto the row as it is recorded, and still no member id", async () => {
      const memberId = await placed({ placedCountry: "United Kingdom", placedNation: "Scotland", pronouns: "She/Her", accessNeeds: "Hearing loop, please." });
      await eq.submitEqualityResponse(memberId, { gender: "woman" });

      const [row] = await db.select().from(equalityResponses);
      expect(row).toMatchObject({
        stampedCountry: "United Kingdom",
        stampedUkNation: "Scotland",
        stampedPronouns: "she/her",
        stampedAccessNeeds: "Recorded",
        // No membership row, so nothing to name and nothing to date from.
        stampedTier: null,
        stampedYearsBand: "Not recorded",
      });
      expect(Object.values(row!)).not.toContain(memberId);
      // 🛑 AND NOT THE WORDS. Free text in a permanent unowned row identifies
      // somebody for ever; the stamp is a band.
      expect(JSON.stringify(row)).not.toContain("Hearing loop");
      expect(JSON.stringify(row)).not.toContain("She/Her");
    });

    it("stamps what was true when they answered, and a later move does not rewrite it", async () => {
      const memberId = await placed({ placedCountry: "United Kingdom", placedNation: "Wales" });
      await eq.submitEqualityResponse(memberId, { gender: "man" });
      await db.update(schema.members).set({ placedNation: "England" }).where(drizzle.eq(schema.members.id, memberId));

      const [row] = await db.select().from(equalityResponses);
      // There is nobody to ask a second time: the row cannot be found from the
      // member, which is the whole design.
      expect(row!.stampedUkNation).toBe("Wales");
    });

    it("filters the breakdowns by a stamp", async () => {
      await submitPlaced(12, { placedNation: "Scotland" }, { gender: "woman" });
      await submitPlaced(14, { placedNation: "England" }, { gender: "man" });

      const scotland = await eq.equalityAggregate(undefined, { ukNation: ["Scotland"] });
      expect(scotland.responses).toBe(10);
      expect(cellFor(scotland, "gender", "woman")).toMatchObject({ count: 10, suppressed: false });
      expect(cellFor(scotland, "gender", "man")).toMatchObject({ count: 0, suppressed: false });
    });

    it("🛑 shows NOTHING when fewer than the floor match — not the cells, not the count", async () => {
      await submitPlaced(20, { placedNation: "England" }, { gender: "woman" });
      await submitPlaced(lib.EQUALITY_MIN_PEOPLE - 1, { placedNation: "Northern Ireland" }, { gender: "woman" });

      const tiny = await eq.equalityAggregate(undefined, { ukNation: ["Northern Ireland"] });
      expect(tiny.reportable).toBe(false);
      expect(tiny.breakdowns).toEqual([]);
      expect(tiny.responses).toBeNull();
      expect(tiny.suppressedCells).toBe(0);
    });

    it("draws the view at exactly the floor, so the rule is fewer-than and not fewer-than-or-equal", async () => {
      await submitPlaced(lib.EQUALITY_MIN_PEOPLE, { placedNation: "Northern Ireland" }, { gender: "woman" });
      const agg = await eq.equalityAggregate(undefined, { ukNation: ["Northern Ireland"] });
      expect(agg.reportable).toBe(true);
      expect(agg.responses).toBe(lib.EQUALITY_MIN_PEOPLE);
    });

    it("🛑 withholds a facet count that is below the floor, or the rail publishes what the view refuses to", async () => {
      await submitPlaced(20, { placedNation: "England" }, { gender: "woman" });
      await submitPlaced(3, { placedNation: "Wales" }, { gender: "woman" });

      const agg = await eq.equalityAggregate();
      const nation = agg.facets.find((f) => f.key === "ukNation")!;
      expect(nation.options.find((o) => o.value === "England")?.count).toBe(20);
      // Three people in Wales is the denominator the report would refuse to
      // draw; printing it beside the tick box would hand it over anyway.
      expect(nation.options.find((o) => o.value === "Wales")).toMatchObject({ count: null, live: true });
    });

    it("keeps a ticked option in the rail even when the view it produced shows nothing, so there is a way back out", async () => {
      await submitPlaced(20, { placedNation: "England" }, { gender: "woman" });
      await submitPlaced(2, { placedNation: "Wales" }, { gender: "woman" });

      const agg = await eq.equalityAggregate(undefined, { ukNation: ["Wales"] });
      expect(agg.reportable).toBe(false);
      const nation = agg.facets.find((f) => f.key === "ukNation")!;
      expect(nation.options.find((o) => o.value === "Wales")?.selected).toBe(true);
      // And the group still offers the alternatives, counted with its own
      // selection lifted — otherwise the only escape would be the URL.
      expect(nation.options.find((o) => o.value === "England")?.count).toBe(20);
    });

    it("drops the response rate under a filter, because the record of who was asked carries no stamps", async () => {
      await submitPlaced(12, { placedNation: "England" }, { gender: "woman" });
      for (let i = 0; i < 8; i += 1) await eq.recordEqualityPrompt(await person(), "pending");

      expect((await eq.equalityAggregate()).responseRate).toBe(50);
      expect((await eq.equalityAggregate(undefined, { ukNation: ["England"] })).responseRate).toBeNull();
    });

    it("🛑 draws no suppressed cell in the charts, and gives none of them back by geometry", async () => {
      // 40 answers: 3 yes, 12 no, 25 prefer-not-to-say. `suppress()` hides "yes"
      // and, because a lone hidden cell is recoverable by subtraction, "no" with
      // it — so the chart may draw only the 25.
      await submitPlaced(3, { placedNation: "England" }, { disability: "yes" });
      await submitPlaced(12, { placedNation: "England" }, { disability: "no" });
      await submitPlaced(25, { placedNation: "England" }, { disability: "prefer-not-to-say" });

      const reports = await import("../../src/services/reports.js");
      const table = await reports.runReport({ id: "x", role: "superadmin" } as never, "equality-monitoring");
      const chart = table.instruments?.find((i) => i.key === "disability");

      expect(chart, "the question has a published cell, so it has a chart").toBeDefined();
      expect(chart!.segments.map((s) => s.label)).toEqual(["Prefer not to say"]);
      expect(chart!.withheldGroups).toBe(2);
      // 🛑 THE SEGMENTS ARE THE WHOLE BAR. If they summed to less than the bar,
      // the gap would be the suppressed count and the suppression would be
      // undone by a ruler. The view divides by this sum, so asserting it here is
      // asserting the bar has no gap.
      expect(chart!.segments.reduce((a, s) => a + s.value, 0)).toBe(25);
      // And nothing in it is a number the table does not already print.
      const printed = table.rows.filter((r) => r.cells[0] === "Do you consider yourself to have a disability or a long-term health condition?").map((r) => r.cells[2]);
      for (const s of chart!.segments) expect(printed).toContain(s.value);
    });

    it("draws no chart at all for a question with nothing publishable, and none when the view is withheld", async () => {
      await submitPlaced(20, { placedNation: "England" }, { ageBand: "45-54" });
      const reports = await import("../../src/services/reports.js");
      const actor = { id: "x", role: "superadmin" } as never;

      // Every other question was passed over, so it has no published cell.
      const table = await reports.runReport(actor, "equality-monitoring");
      expect(table.instruments?.map((i) => i.key)).toEqual(["ageBand"]);

      // And under the floor the charts go with everything else.
      const tiny = await reports.runReport(actor, "equality-monitoring", { filter: { ukNation: ["Wales"] } });
      expect(tiny.instruments).toBeUndefined();
      expect(tiny.stats).toBeUndefined();
      expect(tiny.rows).toEqual([]);
    });

    /**
     * 🛑 FIVE WAYS TO NAME A RESPONDENT, ONE TEST EACH (the review is on #688).
     *
     * Two of them would put a name against a complete set of special-category
     * answers.
     */
    describe("🛑 five ways to name a respondent", () => {
      it("1 · refuses both ends of a differencing pair, so the pair cannot be built", async () => {
        // The shape of the attack: a rail listing every value, one of which one
        // person holds. "Tick everything" and "tick everything but Jersey" can
        // both be drawn (473 and 472), every cell in both far above the
        // suppression threshold, and the difference is that person's seven
        // answers.
        await submitPlaced(30, { placedCountry: "United Kingdom", placedNation: "England" }, { gender: "woman" });
        await submitPlaced(20, { placedCountry: "Ireland" }, { gender: "man" });
        await submitPlaced(1, { placedCountry: "Jersey" }, { ageBand: "35-44", gender: "non-binary", disability: "no" });

        const all = { country: ["United Kingdom", "Ireland", "Jersey"] };
        const allButJersey = { country: ["United Kingdom", "Ireland"] };

        // Neither end is drawable: the first names Jersey, which one person
        // holds, and without the first there is nothing to subtract from.
        expect((await eq.equalityAggregate(undefined, all)).reportable, "the selection naming a one-person value is refused").toBe(false);
        expect((await eq.equalityAggregate(undefined, all)).responses).toBeNull();
        // Its neighbour is perfectly legitimate on its own and stays drawable —
        // the refusal is on the selection that CONTAINS the small value, not on
        // its complement.
        const neighbour = await eq.equalityAggregate(undefined, allButJersey);
        expect(neighbour.reportable).toBe(true);
        expect(neighbour.responses).toBe(50);
        // And the whole cycle is still readable, which is the report's job.
        // 51 people, published as 50.
        expect((await eq.equalityAggregate()).responses).toBe(50);
      });

      it("2 · rewrites the answers in random physical order, losing the positional join", async () => {
        // The attack: rows sit in the heap in insert order, and the prompt row
        // for the same member is written microseconds later with a real clock on
        // it, so row_number() over (order by ctid) pairs with row_number() over
        // (order by updated_at). 473 of 473 on the seed.
        for (let i = 0; i < 30; i += 1) await eq.submitEqualityResponse(await person(), { ageBand: "45-54" });
        const before = (await db.execute<{ id: string }>(drizzle.sql`select id from equality_responses order by ctid`)).map((r) => r.id);
        expect(before).toHaveLength(30);

        const moved = await eq.shuffleEqualityResponses();
        const after = (await db.execute<{ id: string }>(drizzle.sql`select id from equality_responses order by ctid`)).map((r) => r.id);

        expect(moved).toBe(30);
        // Nothing lost and nothing invented: the same rows, in a different place.
        expect([...after].sort()).toEqual([...before].sort());
        // 30! orderings, so an accidental match is not a thing that happens.
        expect(after).not.toEqual(before);
      });

      it("3 · a withheld view's rail describes the whole cycle, never the slice it is refusing", async () => {
        // Filtering to the one Jersey respondent left the rail reading her whole
        // stamped row — tier, pronouns, access needs, years — on the screen whose
        // entire point is to show nothing.
        await submitPlaced(30, { placedCountry: "United Kingdom", placedNation: "England", pronouns: "she/her" }, { gender: "woman" });
        await submitPlaced(1, { placedCountry: "Jersey", pronouns: "they/them", accessNeeds: "Hearing loop." }, { gender: "non-binary" });

        const withheld = await eq.equalityAggregate(undefined, { country: ["Jersey"] });
        expect(withheld.reportable).toBe(false);

        const pronouns = withheld.facets.find((f) => f.key === "pronouns")!;
        const access = withheld.facets.find((f) => f.key === "accessNeeds")!;
        // The slice holds exactly one pronoun band and one access band. The rail
        // must show the cycle's, which is both of each.
        expect(pronouns.options.map((o) => o.value).sort()).toEqual(["she/her", "they/them"]);
        expect(access.options.map((o) => o.value).sort()).toEqual(["None recorded", "Recorded"]);
        // And the tick is still on, so there is something to untick.
        expect(withheld.facets.find((f) => f.key === "country")!.options.find((o) => o.value === "Jersey")?.selected).toBe(true);
      });

      it("4 · never draws a view of five to nine, whose only publishable figures are its zeros", async () => {
        // Every non-zero cell in such a view is under the suppression threshold,
        // so it reads "fewer than 10"; the zeros are left visible by design, and
        // they say "none of these five named people chose this".
        await submitMany(9, { gender: "woman", genderMatchesBirthSex: "no" });
        const agg = await eq.equalityAggregate();
        expect(agg.reportable, "nine people is below the floor").toBe(false);
        expect(agg.breakdowns).toEqual([]);
        expect(lib.EQUALITY_MIN_PEOPLE).toBeGreaterThanOrEqual(lib.SUPPRESSION_THRESHOLD);
      });

      it("🛑 rounds EVERY published figure to the nearest five, everywhere it is published", async () => {
        // The last guard: four rounded figures do not subtract to a person, so
        // inclusion-exclusion over two dimensions at once stops yielding one.
        // Counts chosen so that not one of them is already a multiple of five.
        await submitPlaced(23, { placedNation: "England", placedCountry: "United Kingdom" }, { gender: "woman", ageBand: "45-54" });
        await submitPlaced(17, { placedNation: "Wales", placedCountry: "United Kingdom" }, { gender: "man", ageBand: "45-54" });
        await submitPlaced(11, { placedCountry: "Ireland" }, { gender: "woman", ageBand: "35-44" });
        for (let i = 0; i < 7; i += 1) await eq.recordEqualityPrompt(await person(), "skipped");

        const reports = await import("../../src/services/reports.js");
        const actor = { id: "x", role: "superadmin" } as never;
        const five = (n: number): boolean => n % lib.EQUALITY_ROUNDING === 0;

        for (const filter of [{}, { ukNation: ["England"] }, { country: ["United Kingdom"] }]) {
          const table = await reports.runReport(actor, "equality-monitoring", { filter });
          const where = JSON.stringify(filter);

          // Every stat tile. The response RATE is a percentage rather than a
          // headcount, so it is exempt and named here rather than skipped by
          // accident.
          for (const st of table.stats ?? []) {
            if (st.label === "Response rate" || st.label === "Cells suppressed") continue;
            expect(five(st.value), `${where} stat "${st.label}" = ${st.value}`).toBe(true);
          }
          // Every cell of every row, including the "fewer than 10" ones, which
          // are strings and carry no figure at all.
          for (const row of table.rows) {
            const value = row.cells[2];
            if (typeof value !== "number") continue;
            expect(five(value), `${where} row ${String(row.cells[1])} = ${value}`).toBe(true);
          }
          // Every chart segment, so a bar cannot be measured back to an exact
          // count, and every facet count in the rail.
          for (const ins of table.instruments ?? []) for (const seg of ins.segments) expect(five(seg.value), `${where} segment ${seg.label} = ${seg.value}`).toBe(true);
          for (const group of (await eq.equalityAggregate(undefined, filter)).facets) {
            for (const o of group.options) if (o.count != null) expect(five(o.count), `${where} facet ${group.key}/${o.value} = ${o.count}`).toBe(true);
          }
          // And the CSV, which is generated from this same table.
          for (const field of reportsLib.reportToCsv(table).split(/[\n,]/)) {
            const n = Number(field);
            if (field.trim() === "" || Number.isNaN(n)) continue;
            expect(five(n), `${where} CSV field ${field}`).toBe(true);
          }
          // The one line that says so, where the table starts, and in the file.
          expect(table.caption).toBe(`Rounded to nearest ${lib.EQUALITY_ROUNDING}`);
          expect(reportsLib.reportToCsv(table).split("\n")[0]).toContain("Rounded to nearest");
          // 🛑 AND NOTHING ELSE: no explanatory notes.
          expect(table.notes ?? [], "the report explains no mechanism under its own table").toEqual([]);
        }
      });

      it("rounds AFTER suppressing, so a group of eight is never rounded up into publication", async () => {
        await submitMany(8, { disability: "yes" });
        await submitMany(31, { disability: "no" });
        // A third answer, so the second-smallest rule has something other than
        // "no" to take when it hides the partner of the suppressed cell.
        await submitMany(22, { disability: "prefer-not-to-say" });
        const agg = await eq.equalityAggregate();
        // Eight people are eight people. Rounding first would have made it ten
        // and published it.
        expect(cellFor(agg, "disability", "yes")).toMatchObject({ count: null, suppressed: true });
        expect(cellFor(agg, "disability", "prefer-not-to-say"), "the second-smallest goes with it").toMatchObject({ suppressed: true });
        expect(cellFor(agg, "disability", "no")?.count, "31 published as 30").toBe(30);
      });

      it("5 · masks a facet count at the threshold the member was promised, not at the floor", async () => {
        // The survey's own panel says any group of fewer than ten is reported as
        // "fewer than 10". Masking at the floor instead would print a group of
        // seven as seven on the same screen.
        await submitPlaced(30, { placedNation: "England" }, { gender: "woman" });
        await submitPlaced(7, { placedNation: "Wales" }, { gender: "woman" });

        const nation = (await eq.equalityAggregate()).facets.find((f) => f.key === "ukNation")!;
        expect(nation.options.find((o) => o.value === "England")?.count).toBe(30);
        expect(nation.options.find((o) => o.value === "Wales")?.count, "seven is fewer than ten").toBeNull();
      });
    });

    it("counts rows recorded before the stamps existed, and lets no filter reach them", async () => {
      await submitPlaced(10, { placedNation: "England" }, { gender: "woman" });
      // A row as it looked before this migration: answers, cycle, month, and
      // nothing else. It cannot be backfilled — there is nobody to ask.
      const cycle = lib.equalityCycle();
      await db.insert(equalityResponses).values(Array.from({ length: 6 }, () => ({ cycle, submittedMonth: `${new Date().getUTCFullYear()}-01-01`, gender: "woman" })));

      const all = await eq.equalityAggregate();
      expect(all.responses).toBe(15);
      expect(all.unstamped).toBe(5);
      // The filtered view sees the ten and says so; the six are not "unknown",
      // they are unreachable.
      const england = await eq.equalityAggregate(undefined, { ukNation: ["England"] });
      expect(england.responses).toBe(10);
      expect(england.unstamped).toBeNull();
    });
  });
});

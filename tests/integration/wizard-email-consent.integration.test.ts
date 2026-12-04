import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE WIZARD'S EMAIL STEP, AND A MEMBER WHO HAS ALREADY SAID NO.
 *
 * 🛑 THIS PINS A DECISION. Pre-ticking a member's stored categories would
 * avoid showing four empty boxes to somebody whose rows say otherwise, and the
 * step deliberately does not do it, for this reason:
 *
 *   `optIn = false` WITH stored category `true`s IS A REAL STATE, and the way it
 *   arises is a member pressing "Unsubscribe from everything" in an email footer
 *   — `recordUnsubscribe` flips the master alone and leaves every category
 *   exactly as they set it (src/pages/unsubscribe.astro). Pre-ticking from
 *   storage would therefore put ticks in four consent boxes for somebody who has
 *   just unsubscribed from everything, and ONE press of "Confirm and continue"
 *   would put them back on the list.
 *
 * So the screen's `optIn && stored` gate stays, and the route must not write
 * four explicit falses over answers the screen has never shown when the member
 * confirms over those four empty boxes.
 *
 * 🛑 BOTH HALVES ARE ASSERTED HERE BECAUSE EITHER ONE ALONE IS A DEFECT. The
 * gate without the route rule is the silent overwrite; the route rule with
 * pre-ticking is the accidental resubscribe. A later reader who finds the gate
 * odd and "fixes" it will fail the first test in this file.
 *
 * The display half — that the boxes are drawn unticked for a refusing member and
 * as stored for a consenting one — is `tests/unit/wizard-email-step-consent.test.ts`,
 * because .astro renders nowhere in this suite.
 */
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the wizard's email step and an existing refusal (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/welcome/email-prefs.js");
  let prefs: typeof import("../../src/services/email-prefs.js");
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    route = await import("../../src/pages/api/welcome/email-prefs.js");
    prefs = await import("../../src/services/email-prefs.js");
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  let n = 0;
  const member = async (): Promise<string> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: `Consent${n}`, lastName: "Test", email: `consent${n}@example.org` })
      .returning({ id: schema.members.id });
    return m!.id;
  };

  const actorFor = (id: string) => ({ id, role: "member" as const });

  /**
   * The member's own answers, given the way a member gives them: the account
   * form's own service, so the rows under this test are the rows the Society
   * really holds. Newsletter, Journal and Events yes, Announcements no.
   *
   * \u{1F6D1} `ad-hoc` IS NOT AMONG THEM, AND CANNOT BE. Direct messages are
   * not a switch: a member cannot opt out of being contacted
   * by the Society about their own affairs. So it is not an answer a member
   * gives, the account form does not write it, and it reads back as subscribed
   * wherever it appears below.
   */
  const THEIR_ANSWERS = { newsletter: true, noticeboard: true, announcements: false, journal: true, "event-reminders": true } as const;

  /** What the stored map therefore reads back as: their four, and `ad-hoc`
   *  subscribed because nobody was ever offered the chance to turn it off. */
  const STORED_ANSWERS = { ...THEIR_ANSWERS, "ad-hoc": true } as const;

  /** Press "Confirm and continue" on the step, with `ticked` boxes ticked.
   *  A minimal Astro APIContext — the route uses only these three. */
  const confirm = (memberId: string, ticked: readonly string[]): Promise<Response> => {
    const body = new FormData();
    body.set("mode", "welcome");
    // The marker field the form always carries: it is what makes a refusal
    // recordable at all, so a test posting without it would exercise nothing.
    body.set("prefsSubmitted", "1");
    for (const k of ticked) body.set(`cat:${k}`, "1");
    return route.POST({
      request: new Request("http://localhost/api/welcome/email-prefs", { method: "POST", body }),
      locals: { actor: actorFor(memberId) },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };

  const masterOf = async (id: string): Promise<boolean> => {
    const [m] = await db.select({ optIn: schema.members.marketingOptIn }).from(schema.members).where(eq(schema.members.id, id));
    return m!.optIn;
  };

  /**
   * A member who chose four answers and then unsubscribed from everything.
   *
   * 🛑 ARRANGED THROUGH `recordUnsubscribe`, NOT BY WRITING THE COLUMN. That is
   * the function the footer link calls, and the claim this whole file rests on
   * is that it leaves the categories alone — asserted below rather than assumed,
   * because if it ever stopped being true the state this file is about would
   * stop existing and every test here would go on passing.
   */
  async function unsubscribedMember(): Promise<string> {
    const id = await member();
    await prefs.setOwnMarketing(actorFor(id), true, THEIR_ANSWERS);
    await campaigns.recordUnsubscribe(id);

    expect(await masterOf(id), "the footer link turns the master switch off").toBe(false);
    expect(await prefs.getOwnMarketing(actorFor(id)), "…and leaves the four answers exactly as the member set them").toEqual({
      optIn: false,
      // The four the member answered, plus `ad-hoc` reading subscribed because
      // it is not a switch — see THEIR_ANSWERS.
      categories: STORED_ANSWERS,
    });
    return id;
  }

  it("🛑 confirming over the empty boxes writes NO category for a member who has unsubscribed", async () => {
    const id = await unsubscribedMember();

    // What the member sees is four empty boxes (the display half), so this is
    // what pressing the button posts: the marker, and nothing else.
    await confirm(id, []);

    expect(await prefs.getOwnMarketing(actorFor(id)), "the four answers the screen never showed must survive the press").toEqual({
      optIn: false,
      categories: STORED_ANSWERS,
    });
  });

  it("does not re-record the refusal either — the master switch is left as it was", async () => {
    const id = await unsubscribedMember();
    const [before] = await db.select({ at: schema.members.unsubscribedAt }).from(schema.members).where(eq(schema.members.id, id));

    await confirm(id, []);

    expect(await masterOf(id)).toBe(false);
    // 🛑 THE DATE, NOT JUST THE FLAG. Turning the master off writes
    // `unsubscribed_at = now()` every time it runs (`setMarketingMaster`), so a
    // route that wrote `false` over `false` would leave the flag looking
    // untouched while moving the date of the refusal off the member's own
    // unsubscribe and onto a wizard step they walked past. The flag is what the
    // send path reads; the date is the evidence of when they said it.
    const [after] = await db.select({ at: schema.members.unsubscribedAt }).from(schema.members).where(eq(schema.members.id, id));
    expect(after!.at).toEqual(before!.at);
  });

  it("🛑 but ticking a box is still an affirmative act, and it writes both halves", async () => {
    // The guard must not become a trap: a member who HAS unsubscribed and now
    // wants one of these back has to be able to say so on this screen. This is
    // the assertion that stops "leave a refusal alone" being implemented as
    // "ignore this member".
    const id = await unsubscribedMember();

    await confirm(id, ["announcements"]);

    expect(await prefs.getOwnMarketing(actorFor(id))).toEqual({
      optIn: true,
      // Every category the form carries, so an absent one is a real "no thank
      // you" — including `newsletter`, which they had said yes to before and
      // have now left unticked on a screen that showed them the question.
      categories: { newsletter: false, noticeboard: false, announcements: true, journal: false, "ad-hoc": true, "event-reminders": false },
    });
  });

  it("a member whose master switch is ON has their stored categories to show, and confirming writes what they choose", async () => {
    const id = await member();
    await prefs.setOwnMarketing(actorFor(id), true, THEIR_ANSWERS);

    // The data the step draws from. With `optIn` true, `optIn && stored` IS
    // stored — so the boxes it renders are the member's own answers.
    expect(await prefs.getOwnMarketing(actorFor(id))).toEqual({ optIn: true, categories: STORED_ANSWERS });

    // And nothing about the guard stops a consenting member changing their mind.
    await confirm(id, ["newsletter"]);
    expect(await prefs.getOwnMarketing(actorFor(id))).toEqual({
      optIn: true,
      categories: { newsletter: true, noticeboard: false, announcements: false, journal: false, "ad-hoc": true, "event-reminders": false },
    });
  });

  it("🛑 still records a FIRST refusal, because the guard is keyed on a RECORDED no", async () => {
    // 🛑 THE DISTINCTION THE ROUTE TURNS ON, and the one an "if the master is
    // off, do nothing" reading would lose. `members.marketing_opt_in` DEFAULTS
    // TO TRUE and carries no provenance until somebody answers, which is the
    // unevidenced state this step was built to end — the 145 members opted out
    // on a WordPress record that does not exist. A member in it who ticks
    // nothing is not a refusal being overwritten; they are the first refusal
    // being recorded, and it must be written, dated and sourced.
    const id = await member();
    expect(await masterOf(id), "the column's own default, before anybody has been asked").toBe(true);
    const [fresh] = await db.select({ at: schema.members.marketingOptInAt }).from(schema.members).where(eq(schema.members.id, id));
    expect(fresh!.at, "and no provenance, which is what makes it unevidenced").toBeNull();

    await confirm(id, []);

    const [stamped] = await db
      .select({ opt: schema.members.marketingOptIn, at: schema.members.marketingOptInAt, unsub: schema.members.unsubscribedAt })
      .from(schema.members)
      .where(eq(schema.members.id, id));
    expect(stamped!.opt, "ticking nothing is a perfectly clear none, and it is written").toBe(false);
    // 🛑 `unsubscribed_at` IS WHERE A REFUSAL'S DATE LIVES, and `marketing_opt_in_at`
    // stays null on purpose: `setMarketingMaster` stamps the consent columns only
    // on the transition TO on, because "the consent that preceded it still
    // happened" and this member has none preceding it. So the evidence of the
    // refusal is the withdrawal date, which is the column the test must read.
    expect(stamped!.unsub, "the refusal is evidence now rather than an absence").not.toBeNull();
    expect(stamped!.at, "and it does not invent a consent that never happened").toBeNull();
  });

  it("a refuser re-ticking Newsletter alone records no Noticeboard choice (no script, then with it)", async () => {
    const id = await unsubscribedMember(); // master off: the step draws every box empty
    await confirm(id, ["newsletter"]);
    const held = async () => (await db.select({ c: schema.memberEmailPrefs.category }).from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, id))).map((r) => r.c);
    expect(await held()).not.toContain("noticeboard");
    expect(await held()).not.toContain("noticeboard:in");
    expect((await prefs.getOwnMarketing(actorFor(id)))!.categories.noticeboard).toBe(true);
  });
});

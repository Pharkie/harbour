import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

import {
  loginAsAutoRenewer,
  loginAsFinishingStudent,
  loginAsFreeYearEndingMember,
  loginAsLifeMember,
  signInAsAdminApi,
} from "./_auth.js";
import { FINISHING_EMAIL, makeHomeAddressUnplaceable, putBackOnTheStudentRate, restoreSeededHomeAddress } from "./_fixtures.js";
import { AUTO_RENEWER_EMAIL, FREE_YEAR_ENDING_EMAIL, LIFE_EMAIL, resetWizardRecord } from "./_wizard-record.js";

/**
 * 🛑 EVERY SEEDED SHAPE MUST REACH THE END OF THE ANNUAL ROUND.
 *
 * A member whose only fault is an incomplete record (no postcode on file, which
 * describes a great many of the ~680 people this flow will meet once) must not
 * meet a step that refuses her, tells her to tick a box she has ticked, and
 * leaves the membership survey and the finish unreachable.
 *
 * `renew-annual.spec.ts` asserts what the second MODE does differently — the
 * rail, the cycle, the payment step's wording. This file asserts something
 * blunter: that each of the four shapes the seed builds can walk from the first
 * step to the last without meeting a wall. A wizard that is correct on every
 * screen and impassable on one is a wizard nobody finishes.
 *
 * 🛑 IT NEVER PRESSES A PAYMENT BUTTON. "Add a payment card" and "Renew now"
 * leave for Stripe, and no test may call the real thing. The walk takes the
 * confirmation or the skip, which is what the great majority of members will do
 * on that screen anyway.
 *
 * 🛑 AND EVERY TEST STARTS FROM THE SEEDED RECORD. Confirming a cycle is a
 * ONE-WAY DOOR by design — `hasConfirmedThisCycle` is what stops a member being
 * walked round a journey they finished last week — and other specs in the
 * shard finish these same logins' rounds. So each test resets the login's
 * wizard record at its start and again in a `finally` (`resetWizardRecord`),
 * puts back anything else it depends on that another spec moves, and then
 * expects one page at each step rather than whichever page an earlier spec
 * left.
 */

type Shape = {
  name: string;
  email: string;
  login: (page: Page) => Promise<void>;
  /** A card on file makes the payment step a confirmation; without one, its
   *  only control leaves for Stripe. */
  hasCard: boolean;
  /** Puts back what another spec moves and this walk depends on. */
  arrange?: (browser: Browser) => Promise<void>;
};

const SHAPES: Shape[] = [
  // The four the seed builds for the annual round. Each differs at the payment
  // step and nowhere else, which is exactly why the rest of the journey has to
  // be proved for all of them rather than for one.
  { name: "the auto-renewer", email: AUTO_RENEWER_EMAIL, login: loginAsAutoRenewer, hasCard: true },
  // renew-annual.spec.ts moves this student onto the UK rate, which does not
  // ask the still-training question.
  { name: "the finishing student", email: FINISHING_EMAIL, login: loginAsFinishingStudent, hasCard: false, arrange: putBackOnTheStudentRate },
  { name: "the member whose free year is ending", email: FREE_YEAR_ENDING_EMAIL, login: loginAsFreeYearEndingMember, hasCard: false },
  // The address tests below blank this member's address and put it back.
  { name: "the life member", email: LIFE_EMAIL, login: loginAsLifeMember, hasCard: false, arrange: (browser) => restoreSeededHomeAddress(browser, LIFE_EMAIL) },
];

/** Which step of the wizard the page is standing on. */
const stepOf = (page: Page): string => new URL(page.url()).pathname.split("/").pop() ?? "";

/** Answer the Find a therapist question and wait for the step it leads to. */
async function answerListing(page: Page, yes: boolean): Promise<void> {
  await page.goto("/renew/step/listing");
  await page.getByRole("radio", { name: yes ? "Yes, include me" : "No, keep me out of Find a therapist" }).check();
  await Promise.all([
    page.waitForURL(/\/renew\/step\/(listing-about|done)/),
    page.getByRole("button", { name: "Confirm and continue" }).click(),
  ]);
}

/**
 * Take this step's one way forward, without touching money and without
 * changing the fixture, and assert that it moved the member on.
 *
 * 🛑 ONE EXPECTED CONTROL PER STEP, NAMED. "Confirm and continue" is a BUTTON
 * where the step has something to save and a LINK where it has not (the
 * payment step for a member with a card on file), and the walk asks for the
 * one this member's record makes true. A step whose control has gone fails
 * here, by name, rather than being crossed some other way.
 *
 * 🛑 THE TRAINING STEP IS ANSWERED "STILL TRAINING" ON PURPOSE. Answering "I
 * have finished" MOVES THE MEMBER'S TIER — that is the whole point of the step
 * sitting before the payment screen — and `renew-annual.spec.ts` owns that
 * journey. "Still training" leaves the tier as it is.
 *
 * 🛑 "No" AT THE LISTING QUESTION, AND THE LISTING PATH IS ITS OWN TEST BELOW.
 * Saying yes takes the member into two more steps whose preconditions are about
 * ADDRESSES rather than about this member's shape, so a yes would turn "can a
 * life member finish?" into a test about the directory invariant. That question
 * is asked on its own, with its own fixture and its own cleanup.
 *
 * 🛑 THE RAIL IS HOW THE WALK PASSES THE PAYMENT STEP OF A MEMBER WITH NO CARD,
 * whose only control opens Stripe, and no test may call the real thing. Free
 * navigation is the way past a step you are not answering, so using it here is
 * also the assertion that it works.
 */
async function advance(page: Page, shape: Shape): Promise<void> {
  const step = stepOf(page);
  const confirm = page.getByRole("button", { name: "Confirm and continue", exact: true });

  switch (step) {
    case "training":
      await page.getByRole("radio", { name: "Yes, I’m still in training" }).check();
      await press(page, step, confirm);
      return;
    case "listing":
      await page.getByRole("radio", { name: "No, keep me out of Find a therapist" }).check();
      await press(page, step, confirm);
      return;
    case "details":
    case "email":
      await press(page, step, confirm);
      return;
    case "card":
      if (shape.hasCard) {
        await press(page, step, page.getByRole("link", { name: "Confirm and continue", exact: true }));
        return;
      }
      await expect(page.getByRole("button", { name: /^(Add a payment card|Renew now)$/ }), `${shape.name}'s payment step asks for a card or a payment`).toBeVisible();
      await followTheRail(page, step);
      return;
    default:
      throw new Error(`"${step}" is a step this walk has no expected way through for ${shape.name}; add it to advance()`);
  }
}

/** Press a step's control, and assert the member is now on another step. */
async function press(page: Page, step: string, control: Locator): Promise<void> {
  const before = page.url();
  await expect(control, `"${step}" offers its way forward`).toBeVisible();
  await control.click();
  await settled(page, before);
  const said = (await page.getByRole("alert").allInnerTexts()).map((t) => t.trim()).filter(Boolean);
  expect(stepOf(page), `pressing on "${step}" did not move the member on${said.length ? `: ${said.join(" ")}` : ""}`).not.toBe(step);
}

/** Move to the next entry in the member's own rail. */
async function followTheRail(page: Page, step: string): Promise<void> {
  const rail = page.locator("[data-wizard-rail] a");
  const hrefs = await rail.evaluateAll((links) => links.map((l) => l.getAttribute("href") ?? ""));
  const here = hrefs.findIndex((h) => h.endsWith(`/${step}`));
  expect(here, `"${step}" is not in its own rail`).toBeGreaterThanOrEqual(0);
  expect(here + 1, `"${step}" is the last step, so the rail has nowhere to go`).toBeLessThan(hrefs.length);
  const next = hrefs[here + 1]!;
  // A rail entry is a plain link to a known step, so there is no doubt about
  // where it goes and no reason to settle on the network: wait for THAT step.
  await Promise.all([page.waitForURL((u) => u.pathname === next, { timeout: 20000 }), rail.nth(here + 1).click()]);
}

/**
 * 🛑 WHAT A PRESS ON A WIZARD STEP ACTUALLY DOES, WAITED FOR HONESTLY.
 *
 * Not `waitForLoadState("networkidle")`: a 500ms quiet period after every
 * press in this file's walks is not a fact about the wizard at all. A press has
 * exactly three outcomes and each has its own observable answer:
 *
 *  1. THE BROWSER REFUSED IT. The details step marks its fields `required`, so
 *     for a member whose record is incomplete Chromium blocks the submit, fires
 *     `invalid` and focuses the first bad control. No request is made, so there
 *     is nothing to wait for, and asking the focused element whether it is
 *     valid answers in one round trip instead of 500ms.
 *  2. THE SERVER REFUSED IT, and says so in an `alert` at the same step. The
 *     caller quotes that alert, so waiting for it IS waiting for what the
 *     assertion reads.
 *  3. IT MOVED. Then the URL changes, and that is what the caller reads.
 *
 * 2 and 3 are raced because only the wizard knows which it is about to be; 1 is
 * checked first because it produces neither. The generous timeout is not a
 * settle — nothing waits it out on the common path — it is the ceiling for a
 * server-rendered POST on a loaded box, and reaching it means the press did
 * nothing at all, which the caller then reports as "did not move the member on".
 */
async function settled(page: Page, before: string): Promise<void> {
  const refusedInTheBrowser = await page.evaluate(() => {
    const el = document.activeElement as Partial<HTMLInputElement> | null;
    return typeof el?.checkValidity === "function" && !el.checkValidity();
  });
  if (refusedInTheBrowser) return;
  await Promise.race([
    page.waitForURL((u) => u.href !== before, { timeout: 20000 }).catch(() => {}),
    page.getByRole("alert").first().waitFor({ state: "visible", timeout: 20000 }).catch(() => {}),
  ]);
}

for (const shape of SHAPES) {
  test(`${shape.name} walks the annual round from the first step to the last`, async ({ page, browser }) => {
    test.setTimeout(45_000);
    await resetWizardRecord(shape.email);
    await shape.arrange?.(browser);
    try {
      await shape.login(page);
      // 🛑 STARTS AT A STEP, NOT AT `/renew`, because `/renew` resumes where the
      // member stopped, and the details step is walked in both modes by every
      // shape.
      await page.goto("/renew/step/details");

      // 🛑 …AND THEN BACK TO WHEREVER THEIR RAIL ACTUALLY BEGINS. The payment
      // step LEADS the round for a member with nothing to collect, so for two of
      // these four shapes the details step is not the first one, and a walk that
      // started there would step over the payment screen entirely. The rail is
      // the member's own ordering, read off the page rather than assumed here.
      const first = await page.locator("[data-wizard-rail] a").first().getAttribute("href");
      expect(first, "the rail drew no steps at all").toBeTruthy();
      await page.goto(first!);

      const seen: string[] = [];
      // A generous ceiling rather than a fixed count: the four shapes walk
      // different numbers of steps, and a hard-coded length is a test that has to
      // be edited every time the wizard gains one.
      for (let i = 0; i < 12 && stepOf(page) !== "done"; i += 1) {
        const step = stepOf(page);
        seen.push(step);

        // 🛑 NO STEP MAY BE A WALL. An alert here means the member was refused,
        // which is precisely the wall this file exists to catch, so the failure
        // names the step and quotes the words.
        const alerts = (await page.getByRole("alert").allInnerTexts()).map((t) => t.trim()).filter(Boolean);
        expect(alerts, `${shape.name} was refused on "${step}"`).toEqual([]);

        await advance(page, shape);

        // 🛑 AND NO STEP MAY LEAVE THE ANNUAL ROUND. A step link written as a
        // literal `/welcome/step/…` drops a member walking the renewal into the
        // cut-over journey mid-flow — silently, and on a branch that completes the
        // journey, in a way that writes the WRONG record and leaves them to be
        // chased again.
        expect(page.url(), `"${step}" sent ${shape.name} out of the annual round`).toContain("/renew/step/");
      }

      expect(stepOf(page), `${shape.name} did not reach the finish; walked ${seen.join(" → ")}`).toBe("done");

      // 🛑 THE FINISH IS A REAL SCREEN WITH SOMETHING TO PRESS, and that is the
      // SUBMIT rather than a way out. The three where-next cards and the note
      // form sit behind the confirmation. The walk stops here: what the press
      // records is renew-annual.spec.ts's and wizard-completion.spec.ts's subject.
      await expect(page.getByRole("button", { name: "Submit", exact: true }), `${shape.name} reached a finish with nothing to press`).toBeVisible();
    } finally {
      await resetWizardRecord(shape.email);
    }
  });
}

/**
 * Take every work address off the life member, as the office would.
 *
 * 🛑 THROUGH THE ADMIN, BECAUSE THE MEMBER CANNOT DO IT ONCE SHE OPTS OUT.
 * `/account/profile` renders nothing but "you're not listed" for a member who is
 * not in the directory, so the addresses she added while listed are unreachable
 * from her own pages — and `removeWorkLocation` refuses while she IS listed and
 * that address is the only thing placing her. The staff record is the one screen
 * that can always see them, which is a fair description of why it exists.
 * (That gap is real product behaviour, not a test artefact.)
 */
async function clearWorkAddresses(browser: Browser): Promise<void> {
  const ctx = await browser.newContext();
  try {
    const api = ctx.request;
    const origin = new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;
    await signInAsAdminApi(api, origin);

    const found = await api.get(`/api/members?q=${encodeURIComponent(LIFE_EMAIL)}`);
    expect(found.status(), "finding the life-member fixture").toBe(200);
    const rows = ((await found.json()) as { members?: { id: string; email: string }[] }).members ?? [];
    const me = rows.find((m) => m.email === LIFE_EMAIL);
    expect(me, `the ${LIFE_EMAIL} fixture must exist — src/db/seed.ts`).toBeTruthy();

    const list = await api.get(`/api/members/${me!.id}/work-locations`);
    expect(list.status(), "reading the fixture's addresses").toBe(200);
    const { locations = [] } = (await list.json()) as { locations?: { id: string }[] };
    for (const l of locations) {
      const gone = await api.delete(`/api/members/${me!.id}/work-locations/${l.id}`, { headers: { origin } });
      // 🛑 THE CLEANUP ASSERTS ITS OWN WORK. A cleanup that quietly does nothing
      // is worse than none: the litter lands on the NEXT run's preconditions and
      // reads as a broken change rather than as a spec that did not tidy up.
      expect(gone.status(), "removing a leftover work address").toBe(200);
    }
    const after = await api.get(`/api/members/${me!.id}/work-locations`);
    expect(((await after.json()) as { locations?: unknown[] }).locations ?? []).toHaveLength(0);
  } finally {
    await ctx.close();
  }
}

/**
 * The unplaceable state, and the way back out of it.
 *
 * 🛑 ARRANGED THROUGH THE OFFICE, BECAUSE A MEMBER CANNOT DO IT.
 * `/api/account/details` enforces `lib/required-details.ts`, so a member cannot
 * blank her own address — and a helper that asserted only a STATUS CODE, which
 * a refusal also returns, would pass while changing nothing and fail this file
 * one assertion later on a member who was still placeable. `_fixtures.ts`
 * carries the argument and the read-back.
 */
const blankHomeAddress = (browser: Browser): Promise<void> => makeHomeAddressUnplaceable(browser, LIFE_EMAIL);
const restoreHomeAddress = (browser: Browser): Promise<void> => restoreSeededHomeAddress(browser, LIFE_EMAIL);

/**
 * 🛑 A MEMBER WHOSE OWN ADDRESS CANNOT PLACE HER NEVER STANDS ON "Where you see
 * clients in person". That is not a possible state in the wizard: the details
 * step requires an address, so the only way to arrive with nothing on file is
 * to have passed over the details step — and the honest answer to that is the
 * step that collects one. She arrives there having pressed one thing instead of
 * two.
 *
 * The `!placeable` card is NOT dead code: `/account/profile` and the admin record
 * can still meet it honestly, a staff member looking at a migrated record most of
 * all. The wizard has no route to it.
 */
test("a member with no address on file cannot open 'Where you see clients in person' — she is sent to fix it", async ({ page, browser }) => {
  await clearWorkAddresses(browser);
  await loginAsLifeMember(page);

  try {
    await answerListing(page, true);
    await blankHomeAddress(browser);

    await page.goto("/renew/step/listing-where");

    // 🛑 THE BOUNCE, AND IT NAMES THE STEP IT LANDED ON. A redirect that dropped
    // her on the details form with no explanation would be the same dead end
    // wearing a different URL.
    await expect(page, "an unplaceable member must be sent to the step that collects an address").toHaveURL(
      /\/renew\/step\/details\?error=address_needed_first/,
    );
    const banner = page.getByRole("alert").first();
    await expect(banner).toContainText("need your address");
    // No banner in this wizard points "above" or "below"; it names the problem.
    await expect(banner).not.toContainText("above");
    await expect(banner).not.toContainText("below");
    // It names no link: the step that collects an address is this one.
    await expect(banner.getByRole("link")).toHaveCount(0);

    // 🛑 AND THE WAY OUT IS THE FORM SHE IS LOOKING AT. Filling it in opens the
    // step she asked for — no second refusal, no third screen.
    await page.locator('input[name="address"]').fill("14 Hollin Row");
    await page.locator('input[name="town"]').fill("London");
    await page.locator('input[name="postcode"]').fill("KX4 7HR");
    await page.locator("[data-country-input]").fill("United Kingdom");
    await page.locator('[data-country-listbox] [role="option"]').first().click();
    // 🛑 WAIT FOR THE WRITE, NOT FOR THE NETWORK. The next two lines open
    // another step and assert that the address is on file, so what has to have
    // happened is this form's POST — not "nothing has been requested for 500ms".
    // Navigating away before it lands would abandon the save and the assertion
    // below would fail for a reason that has nothing to do with the step.
    //
    // 🛑 THE ENDPOINT IS `/api/welcome/details` IN BOTH MODES — the annual round
    // and the cut-over journey share the step components, and the form's action
    // is the same in each (`StepDetails.astro`); only the `mode` field differs.
    // A wait that matched on "/renew" would time out on every run, because no
    // request in this journey has that in its path.
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/api/welcome/details"), { timeout: 20000 }),
      page.getByRole("button", { name: "Confirm and continue" }).click(),
    ]);

    await page.goto("/renew/step/listing-where");
    await expect(page, "with an address on file the step opens").toHaveURL(/\/renew\/step\/listing-where/);
    await expect(page.locator('[data-place-card="home"]')).toBeVisible();
  } finally {
    await restoreHomeAddress(browser);
    await answerListing(page, false);
    await clearWorkAddresses(browser);
  }
});

/**
 * 🛑 THE HOME ADDRESS CANNOT BE UNPUBLISHED WHILE IT IS THE ONLY PLACE.
 *
 * At least one address must be on file, so home is mandatory until the member
 * adds a work address, and "I see clients here" is not offered as a switch
 * until then.
 *
 * This is the directory invariant moved from the REFUSAL to the CONTROL. The
 * server guard stays and is still correct — a hand-made POST can still try it —
 * but the ordinary member never meets it.
 */
test("'I see clients here' is on and inert while it is the only address, and an ordinary switch once it is not", async ({ page, browser }) => {
  await clearWorkAddresses(browser);
  await loginAsLifeMember(page);

  try {
    await answerListing(page, true);
    await page.goto("/renew/step/listing-where");
    await expect(page.locator('[data-place-card="work"]'), "the fixture must start with one place only").toHaveCount(0);

    const tick = page.locator("[data-place-home-toggle] input[type=checkbox]");
    await expect(tick, "the only address is published").toBeChecked();
    await expect(tick, "and it cannot be turned off").toBeDisabled();
    // 🛑 THE CONTROL SAYS WHAT TO DO, IN ITS OWN LABEL. The reason alone ("your
    // only address") does not make it obvious that unselecting the home address
    // needs a work address first, and a true fact the reader has to reason from
    // is a dead end with better manners. The label names the action, and the card
    // it names is highlighted underneath.
    await expect(page.locator("[data-place-home-toggle]")).toContainText("add a work address to remove this");
    await expect(page.locator('[data-place-card="add"][data-pointed-at]'), "the card the label points at must be drawn as the target").toHaveCount(1);

    // 🛑 AND IT STILL POSTS. A disabled checkbox sends nothing, so the locked
    // card carries a hidden field of the same name; without it the "was asked"
    // marker would arrive alone, read as a deliberate no, and unpublish the one
    // address she has — the exact silent loss this step's other guards exist to
    // stop, reached from the opposite direction.
    await Promise.all([page.waitForURL(/\/renew\/step\/done/), page.getByRole("button", { name: "Confirm and continue" }).click()]);
    await page.goto("/renew/step/listing-where");
    await expect(page.locator("[data-place-home-toggle] input[type=checkbox]"), "saving the step must not have unpublished it").toBeChecked();

    // Add a work address, and the lock lifts: there is now somewhere else to be
    // found, so unpublishing the home one breaks nothing.
    const add = page.locator('[data-place-card="add"]');
    await add.locator("summary").click();
    await add.getByPlaceholder("e.g. London").fill("Margate");
    await add.getByPlaceholder("e.g. Clapham practice").fill("Consulting room");
    await page.getByRole("button", { name: "Save this address" }).first().click();
    await expect(page.locator('[data-place-card="work"]')).toHaveCount(1);

    const unlocked = page.locator("[data-place-home-toggle] input[type=checkbox]");
    await expect(unlocked, "with a work address it is an ordinary switch again").toBeEnabled();
    await expect(page.locator("[data-place-home-toggle]")).not.toContainText("add a work address to remove this");
    // …and the card stops being drawn as a target, because nothing points at it.
    await expect(page.locator('[data-place-card="add"][data-pointed-at]')).toHaveCount(0);
  } finally {
    await answerListing(page, false);
    await clearWorkAddresses(browser);
  }
});

/**
 * 🛑 MOVING ON MUST NOT CHANGE WHICH JOURNEY YOU ARE ON.
 *
 * A step that links to a literal `/welcome/step/…` drops a member in the annual
 * round into the cut-over journey mid-flow. Moving on without answering is done
 * through the RAIL, whose every href is built from the mode by
 * `wizardStepHref`, and nothing that moves a member on may put them in the
 * other journey.
 */
test("moving on through the rail keeps the member in the annual round, and finishing writes the renewal check", async ({ page }) => {
  await resetWizardRecord(AUTO_RENEWER_EMAIL);
  await loginAsAutoRenewer(page);
  try {
    // Say yes, so the two listing steps are in the rail to be walked at all.
    await answerListing(page, true);

    for (const step of ["details", "email", "listing-about", "listing-where"]) {
      await page.goto(`/renew/step/${step}`);
      // Every entry, not just the next one: a rail that carried one cut-over href
      // among five would be found by a walk that only ever pressed "next".
      const rail = page.locator("[data-wizard-rail] a");
      const count = await rail.count();
      expect(count, `the rail is empty on "${step}"`).toBeGreaterThan(1);
      for (let i = 0; i < count; i += 1) {
        const href = await rail.nth(i).getAttribute("href");
        expect(href, `rail entry ${i} on "${step}" leaves the annual round`).toMatch(/^\/renew\/step\//);
      }
      // And pressing one really does land inside it.
      //
      // 🛑 WAIT FOR THAT ENTRY'S OWN ADDRESS. The loop above has just read every
      // href, so there is no doubt where this click goes — which makes a network
      // settle both slower and less honest than naming it. And the assertion
      // below cannot supply the wait itself: the page is ALREADY on a
      // `/renew/step/` URL, so reading it before the click lands would pass over
      // a navigation that never happened.
      const last = (await rail.last().getAttribute("href")) ?? "";
      await Promise.all([page.waitForURL((u) => u.pathname === last, { timeout: 20000 }), rail.last().click()]);
      expect(page.url(), `the rail's last entry on "${step}" left the annual round`).toContain("/renew/step/");
    }

    // 🛑 AND THE FINISH WRITES THE RENEWAL ROW. The submit returns to the done
    // step of the mode it was posted from (`/renew/step/done` here), so landing
    // anywhere else would mean `completeWizard` had run in the wrong mode.
    //
    // 🛑 NOTHING IS OUTSTANDING FOR THIS MEMBER: a card on file and a home
    // address that places her. The finish with a gap listed beside the Submit
    // is the next test's subject.
    await page.goto("/renew/step/done");
    await expect(page.locator("[data-wizard-gaps]"), "a member with a card and a placeable address owes nothing at the finish").toHaveCount(0);
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit, "an unrecorded round offers the Submit").toBeVisible();

    // 🛑 THE SUBMIT DOES NOT LEAVE. It records and comes back, to the membership
    // survey rather than the confirmation: the survey stands between the submit
    // and the confirmation, so it being on screen is the proof the round was
    // recorded.
    await submit.click();
    await expect(page).toHaveURL(/\/renew\/step\/done/);
    await expect(page.getByRole("heading", { name: "Membership survey", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Renewal complete" }), "nothing may say complete while the page still asks").toHaveCount(0);
    await expect(page.locator("[data-step-back]"), "a recorded round has nothing behind it to go back for").toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send my answers", exact: true }), "the survey stands between the submit and the confirmation").toBeVisible();
    await expect(page.locator("[data-wizard-explore]"), "no Explore button while the survey is still to be decided").toHaveCount(0);

    // The same fact read from the other end: `renewEntry` says this only off a
    // completed `member_renewal_checks` row for the open cycle.
    await page.goto("/renew");
    await expect(page.getByRole("heading", { name: "That’s done for this year" })).toBeVisible();
  } finally {
    // Put the listing answer back where the seed left it.
    await answerListing(page, false);
    await resetWizardRecord(AUTO_RENEWER_EMAIL);
  }
});

/**
 * 🛑 AN OPEN GAP AT THE FINISH NAMES THE STEP THAT CLOSES IT, AND THE SUBMIT
 * RECORDS NOTHING WHILE IT IS OPEN.
 *
 * The Submit is drawn whenever the cycle is open, with the reason it cannot
 * succeed listed beside it: a button that is absent is a page you have to
 * reverse-engineer. A refusal that only says "not yet" is a dead end, so every
 * gap links the step that fixes it. Arranged through the office: no town and no
 * postcode on the life member's own address, which the details step requires.
 */
test("an open gap at the finish links the step that closes it, and the Submit records nothing while it is open", async ({ page, browser }) => {
  await resetWizardRecord(LIFE_EMAIL);
  await blankHomeAddress(browser);
  try {
    await loginAsLifeMember(page);
    await page.goto("/renew/step/done");

    const gaps = page.locator("[data-wizard-gaps]");
    await expect(gaps, "a member with no town or postcode on file has a gap at the finish").toBeVisible();
    await expect(gaps.getByRole("link", { name: /Check we hold the right details/ }), "the gap links the step that collects an address").toBeVisible();

    // 🛑 THE SUBMIT IS STILL OFFERED, AND STILL RECORDS NOTHING. Pressing it
    // returns to this step with the gaps redrawn — the route re-checks — and
    // `/renew` must go on asking, which is what proves nothing was written.
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit, "the submit is always drawn; the reason it cannot succeed is listed beside it").toBeVisible();
    await submit.click();
    await expect(page).toHaveURL(/\/renew\/step\/done/);
    await expect(gaps, "an open gap must survive the press that could not close it").toBeVisible();
    await page.goto("/renew");
    await expect(page, "nothing may be recorded while a gap is open").not.toHaveURL(/\/renew$/);
  } finally {
    await restoreHomeAddress(browser);
    await resetWizardRecord(LIFE_EMAIL);
  }
});

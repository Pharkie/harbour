import { expect, test, type APIRequestContext, type Cookie, type Page } from "@playwright/test";
import { mailbox } from "../../src/lib/org";

import { DEV_OWNER } from "../../src/db/dev-owner";

/** The seeded superadmin's address. Exported because several specs have to FIND
 *  that member in People — their own record is the one they are working on — and
 *  a second copy of it in each file is a second thing to change when the seed
 *  does. Its password is not exported: it is only ever typed into a sign-in,
 *  and both of those live in this file. */
export const SEEDED_ADMIN_EMAIL = DEV_OWNER.email;

/**
 * 🛑 EVERY LOGIN IN THIS SUITE SHARES ONE RATE-LIMIT KEY, AND A FULL KEY REFUSES
 * A CORRECT PASSWORD.
 *
 * `src/pages/api/auth/login.ts` checks `login-ip:<ip>` — 50 attempts in 15
 * minutes (`IP_LIMIT`/`WINDOW`) — BEFORE it looks the member up, and answers a
 * full key with `303 /sign-in?error=rate`. Only a FAILED attempt consumes it,
 * so a passing suite spends about seven a run:
 * `rate-limit.spec.ts`'s six and `auth.spec.ts`'s one. The counters live in the
 * `rate_limits` TABLE, so they outlive a run, and the e2e server binds `::1` —
 * one address, one key, for every spec in the suite.
 *
 * Which means the way to break every admin spec at once is to loop
 * `rate-limit.spec.ts` while debugging it: eight runs inside fifteen minutes
 * fills the window, and `loginAsAdmin` below then waits 20 seconds for an
 * `/admin` heading on a page that is `/sign-in?error=rate`. Fifty specs fail on
 * their first line and the suite reads as "sign-in is broken".
 *
 * Two things stop it, and neither is inside this file:
 * `tests/e2e/_global-setup.ts` empties `rate_limits` before the first spec, and
 * `bun run verify` builds the e2e database from nothing anyway. What is left for
 * you: if sign-in starts refusing correct passwords on a DEV database you have
 * been iterating against, that is the window, not a regression —
 * `delete from rate_limits;` or just run the gate.
 */

const ADMIN_PASSWORD = "harbour-admin";

/** What `src/pages/api/auth/login.ts:88` sets, named in `src/services/auth.ts:17`
 *  (`export const SESSION_COOKIE = "harbour_session"`). Spelled out rather than
 *  imported because `src/services/auth.ts` opens a database connection at module
 *  scope, and a Playwright worker has no business holding one. */
const SESSION_COOKIE = "harbour_session";

/**
 * 🛑 ONE FORM SIGN-IN PER WORKER, AND THE REST ARE THAT SESSION'S COOKIE.
 *
 * Hundreds of call sites use `loginAsAdmin`, and a real form sign-in costs
 * ~0.5s on the gate and more under load, so the sign-in happens once, the
 * cookie is kept, and every context that asks is handed it.
 *
 * Module scope IS worker scope. Playwright gives each worker process its own
 * module registry and keeps that worker across test files, so this holds for a
 * whole shard and is rebuilt from nothing if a failure recycles the worker.
 * There are three shards, so a gate makes three sessions for one member —
 * which is safe because a session is an independent row (`createSession` in
 * `src/services/auth.ts`, insert only) and NOTHING in the app invalidates a
 * member's other sessions on a new sign-in. The two places that do delete rows
 * are `/api/auth/logout` (the presented token only) and `/api/account/password`
 * (`invalidateOtherSessions`), and no spec posts the latter.
 *
 * 🛑 WHICH IS ALSO THE TRAP. A spec that SIGNS OUT while holding this cookie
 * would delete the shared session and every admin spec after it in the shard
 * would fail at its first line. `auth.spec.ts` is the one spec that signs out,
 * and it uses `signInThroughTheForm` below for exactly that reason. If you write
 * another, do the same — do not take the shared session somewhere it can die.
 */
let workerAdminCookies: Cookie[] | null = null;

/**
 * The real sign-in form: a browser form POST, so it carries the Origin header
 * Astro's CSRF check requires.
 *
 * 🛑 EXPORTED FOR THE SPECS THAT MUST NOT SHARE A SESSION, and there are two.
 * `auth.spec.ts` proves the form works and then signs out, which would take the
 * shared session with it; `rate-limit.spec.ts` ends by proving a different
 * account can still sign in from a rate-limited IP, and a cookie that was minted
 * fifteen minutes ago proves nothing about that. Both want a sign-in they own.
 */
export async function signInThroughTheForm(page: Page): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(SEEDED_ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  // Everyone lands on the public site, staff included.
  await page.waitForURL("**/account");
}

/** Put this worker's admin session in the page's cookie jar, signing in through
 *  the form the first time it is asked. `page.request` shares that jar, so a spec
 *  whose next line is an API call is signed in for it too. */
async function adoptTheAdminSession(page: Page): Promise<void> {
  if (workerAdminCookies) {
    await page.context().addCookies(workerAdminCookies);
    return;
  }
  await signInThroughTheForm(page);
  const minted = (await page.context().cookies()).filter((c) => c.name === SESSION_COOKIE);
  // 🛑 ASSERTED, NOT ASSUMED. An empty filter here — a renamed cookie, a
  // sign-in that 303'd somewhere else — would cache nothing, and every later
  // call would silently fall back to a fresh form sign-in: slower than before
  // and green, so nobody would ever find out. Same argument as the read-back in
  // `_global-setup.ts`'s rate-limit sweep.
  expect(
    minted,
    `signing in as ${SEEDED_ADMIN_EMAIL} left no \`${SESSION_COOKIE}\` cookie, so there is no session for this worker to share.\n` +
      "Check src/services/auth.ts's SESSION_COOKIE and src/pages/api/auth/login.ts's cookies.set().",
  ).not.toHaveLength(0);
  workerAdminCookies = minted;
}

/**
 * Signed in as the seeded admin, on `/admin`, with the island mounted.
 *
 * The post-conditions are exactly what a form sign-in leaves behind, so a call
 * site cannot tell the difference; the sign-in itself is one per worker (see
 * above).
 */
export async function loginAsAdmin(page: Page): Promise<void> {
  await adoptTheAdminSession(page);
  await page.goto("/admin");
  // 🛑 20s, not the 5s default. /admin is a client-rendered React island, so this
  // waits for a BUNDLE to download, parse and mount, not for a server render —
  // and it is the first assertion in almost every admin spec. When the box is
  // busy (parallel worktrees, a CI shard) it lands just over 5s and every spec
  // in the file fails at its login step, reporting "the People heading is
  // missing" for what is only a slow machine. Measured here at 4.5s on a cold
  // dev server with nothing else running.
  await expect(page.getByRole("heading", { name: /people|members/i }).first()).toBeVisible({ timeout: 20000 });
}

/**
 * 🛑 AND DO NOT BOTHER DROPPING THE `/admin` LANDING. IT WAS MEASURED.
 *
 * Roughly two hundred of the call sites above go somewhere else on their very
 * next line, so `/admin` is a page they load, mount and throw away — which looks
 * like the obvious next saving after the form sign-in. It is not worth having:
 * measured against unchanged spec files as a control for machine drift, the
 * landing costs about **0.08s a call**, roughly 18s across the whole suite, for
 * a mechanical edit to eighty-odd spec files and a new way for a spec to be
 * subtly wrong (anything reading `page.url()` before it navigates, anything
 * that needs to BE on /admin). The form sign-in was 0.375s a call by the same
 * method, which is what made that one worth doing.
 */

/**
 * Sign in as the seeded admin on a REQUEST CONTEXT rather than in a browser —
 * for a spec whose cleanup needs `people:write` and has no page to drive, or
 * one that arranges its state over HTTP (`page.request` is the page's own jar,
 * so the page is signed in too).
 *
 * Here rather than in a spec so the seeded credentials have one home:
 * `admin-add-person.spec.ts` erases the member it created, and has no browser
 * at the point it does it. A second copy of a seeded password is
 * also what the secret scanner reads as a credential pair, which is a fair
 * complaint about duplication even when the value is printed by `bun run db:seed`
 * on every run.
 *
 * `/api/auth/login` is a real form POST, so it needs a same-origin `Origin`
 * (middleware.ts treats a form-encoded body as form-like), and the session
 * cookie rides that context's own jar afterwards. The redirect target is
 * asserted because a WRONG password 303s just as happily to `/sign-in?error=1`,
 * and the cleanup would then fail for a reason that says nothing about the
 * cleanup.
 */
export async function signInAsAdminApi(api: APIRequestContext, origin: string): Promise<void> {
  const login = await api.post("/api/auth/login", {
    form: { email: SEEDED_ADMIN_EMAIL, password: "harbour-admin" },
    headers: { origin },
    maxRedirects: 0,
  });
  expect
    .soft(login.headers()["location"] ?? "", `signing in as ${SEEDED_ADMIN_EMAIL} over HTTP`)
    .toMatch(/^\/(?!sign-in)/);
}

/**
 * Make the seeded admin listed in Find a therapist, which is a PRECONDITION for
 * the public-profile editor existing at all: /account/profile renders a single
 * line ("You're not listed in Find a therapist, so there's nothing here to
 * publish yet") for a member who is switched off, so every field, form and
 * combobox on it is simply absent.
 *
 * seed.ts starts the admin opted out, so anything that edits the profile has to
 * arrange this itself rather than inherit what an earlier spec left behind.
 *
 * 🛑 AND IT LEAVES THEM ON THE MAP, WHICH IS NOT THE SAME AS HOLDING A POSTCODE.
 * The seed completes every login fixture's postal address (src/db/seed.ts), so
 * the field arrives already full — of a postcode nothing has ever placed. A
 * save skipped because the field is not blank would put the admin in the
 * PUBLIC directory as a row with no coordinates, and an unmapped row is never
 * hidden by the map's viewport (the `mapped` set in find-a-therapist.astro), so
 * every later directory spec would inherit one row too many.
 *
 * 🛑 SW1A 1AA SPECIFICALLY, because the suite may not talk to postcodes.io — a
 * dead socket by design (playwright.config.ts), so the ONLY postcodes that
 * place are the real captured answers in src/db/seed-geocode-cache.ts. Any
 * other value would save happily and leave the member unplaced again.
 *
 * Idempotent: the save is skipped once the field already reads SW1A 1AA, and
 * the opt-in is skipped once it is on. 🛑 THE CALLER PUTS IT BACK, unlisted at
 * the seed's postcode, in an `afterEach` armed before this runs
 * (account-profile.spec.ts `unlistAsSeeded`).
 */
const LISTED_POSTCODE = "SW1A 1AA";

export async function ensureListed(page: Page): Promise<void> {
  await page.goto("/account/details");
  const postcode = page.locator('input[name="postcode"]');
  if ((await postcode.inputValue()).trim() !== LISTED_POSTCODE) {
    await postcode.fill(LISTED_POSTCODE);
    await Promise.all([page.waitForURL(/saved=1|error=/), page.getByRole("button", { name: "Save details" }).click()]);
  }
  await page.goto("/account");
  const optIn = page.locator('input[name="directoryOptIn"]');
  if (await optIn.isChecked()) return;
  // A real checkbox under CSS styling (sr-only): focus + Space, as a keyboard
  // user drives it. It posts /api/account/listing on change — there is no Save.
  await optIn.focus();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/account/listing") && r.request().method() === "POST"),
    page.keyboard.press("Space"),
  ]);
  // 🛑 THE POST ANSWERS WITH A REDIRECT, SO THE RESPONSE ARRIVING IS NOT THE
  // NAVIGATION FINISHING. The switch is wired to `el.form?.requestSubmit()`
  // (`account.astro`), a real navigation, and `api/account/listing.ts` ends in a
  // 303 on every path. `waitForResponse` resolves on the 303 while the browser
  // is still going to the page it names, and `waitForLoadState()` cannot close
  // it — it can settle against the page being navigated AWAY from. Wait for
  // the URL it lands on (tests/e2e/CLAUDE.md).
  await page.waitForURL(/[?&](listing|optin|error)=/);
}

/**
 * Sign in and land wherever the site puts them.
 *
 * 🛑 SIGN-IN DOES NOT ALWAYS MEAN `/account`, AND THAT IS THE FEATURE. With the
 * required-action funnel (src/lib/required-actions.ts) a member who owes the
 * cut-over welcome is sent there first, from whatever page they asked for. A
 * renewal that is due only draws a banner. A `waitForURL("**\/account")`
 * would not fail on that; it would HANG for twenty seconds and then report a
 * missing account page, which says nothing about what happened.
 *
 * So the check names every place a sign-in can honestly end. A helper whose
 * caller needs the account page itself calls `clearRequiredAction` after this.
 *
 * 🛑 THE SIGN-IN ITSELF GOES OVER HTTP, NOT THROUGH THE FORM. `page.request`
 * shares the page's cookie jar, so the POST signs the page in; the browser then
 * goes where the 303 points and is redirected on from there exactly as a press
 * of "Sign in" would be. The form is `auth.spec.ts`'s subject. Driven here, it
 * put a click that waits for animation frames in front of every member spec,
 * and a renderer that stops producing them (it does, at high swap) failed specs
 * before they reached anything they test.
 */
async function signInAndLand(page: Page, email: string, password: string): Promise<void> {
  const origin = new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;
  const res = await page.request.post("/api/auth/login", { form: { email, password }, headers: { origin }, maxRedirects: 0 });
  const location = res.headers()["location"] ?? "";
  // A wrong password, a full rate-limit window and a two-factor challenge all
  // answer 303 too, each back to a /sign-in page.
  expect(location, `signing in as ${email} (HTTP ${res.status()})`).toMatch(/^\/(?!sign-in)/);
  await page.goto(location);
  await expect(page).toHaveURL(/\/(account|renew|welcome)(\/|\?|$)/);
}

/**
 * Walk this member past whatever the funnel is holding them on, so a spec about
 * something else can reach the page it is about.
 *
 * 🛑 IT COMPLETES THE JOURNEY RATHER THAN BYPASSING IT, because there is no
 * bypass and there must not be one ("before they can do anything else").
 * This is the same POST the wizard's own last button makes,
 * so the fixture ends in the state a real member ends in: recorded as having
 * walked it this cycle. Idempotent, which the unsharded local gate requires —
 * a member who finished on a previous run is simply not intercepted.
 *
 * 🛑 AND THE LOOP CAP IS AN ASSERTION, not defensive coding. Three completions
 * is more than the number of interrupts; still being funnelled after that is
 * either a redirect loop or an interrupt that cannot be satisfied, and both are
 * a lockout of the whole membership rather than a broken test.
 */
export async function clearRequiredAction(page: Page): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await page.goto("/account");
    const url = new URL(page.url());
    if (!/^\/(renew|welcome)\//.test(url.pathname)) return;
    const mode = url.pathname.startsWith("/renew") ? "renew" : "welcome";

    // 🛑 THE STILL-TRAINING QUESTION HAS TO BE ANSWERED FIRST, because the last
    // step is the submit. `/api/welcome/complete` refuses while
    // `wizardCompleteness` reports a gap, and for the two student fixtures the
    // gap is this question — so without it the loop below posts three times,
    // records nothing, and the member is still held. "Yes, still training" is
    // the neutral answer: it satisfies the question for this cycle and leaves
    // the fixture's TIER exactly as seeded, which is what the specs using this
    // helper are about. A fixture that is not due it gets a harmless refusal.
    await page.request
      .post("/api/welcome/training", {
        form: { mode, still_training: "yes" },
        headers: { origin: url.origin },
        maxRedirects: 0,
      })
      .catch(() => undefined);

    const res = await page.request.post("/api/welcome/complete", {
      form: { mode },
      headers: { origin: url.origin },
      maxRedirects: 0,
    });
    expect(res.status(), `finishing the ${mode} journey this fixture is being held on`).toBe(303);
    // 🛑 A 303 IS NOT A SUCCESS. The route answers 303 either way — to the
    // account page when it recorded the confirmation, and back to the finish
    // step with `?error=incomplete` when it refused. Reading only the status
    // would make a refusal look like a completion, and the loop would spin
    // three times before failing with a message about redirect loops that
    // names the wrong cause entirely.
    const location = res.headers()["location"] ?? "";
    expect(location, `the journey could not be finished — ${location}. Something in wizardCompleteness is unsatisfiable for this fixture.`).not.toContain(
      "error=incomplete",
    );
  }
  await page.goto("/account");
  await expect(
    page,
    "the funnel would not let this member go after three completions — a redirect loop, or an interrupt nothing can satisfy.\n" +
      "Both lock out every member at once; see src/lib/required-actions.ts and tests/unit/required-actions.test.ts.",
  ).toHaveURL(/\/account/);
}

/**
 * Logs in as a plain MEMBER — role `member` with an active membership — which is
 * the branch of `hasReadAccess` that matters for the journal paywall. Signing in
 * as the admin proves nothing about membership: staff are entitled by role, so an
 * admin reads a paywalled article even if every membership check is broken.
 *
 * Uses the seeded STUDENT fixture because its email is fixed in seed.ts. The
 * other member login (`MEMBER_PW`) is the first active fixture member by email
 * (`DEV_MEMBER_EMAIL`), so its address changes whenever the fixture data does.
 *
 * 🛑 NOT FOR ANYTHING ABOUT FIND A THERAPIST. The student tier carries no
 * listing, so this member has no listing card on /account and no Find a
 * therapist steps in the welcome wizard. Membership gates do not care —
 * they ask whether the membership is live, which it is — but a spec that needs
 * a member who can be listed wants `loginAsQualifiedMember` below.
 */
export async function loginAsMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("student"), "harbour-student");
  await expectOrdinaryMember(page, mailbox("student"));
}

/**
 * 🛑 THE TWO "ORDINARY MEMBER" FIXTURES MUST HAVE NOTHING OUTSTANDING, and this
 * says so where the failure is readable.
 *
 * Many specs sign in as one of them to test something that has nothing to do
 * with renewals, so the moment either falls inside a reminder window the funnel
 * redirects them out of the thing under test. Both are on relative dates
 * (src/db/seed.ts), 120 days out, clear of the widest window twice over. This
 * assertion is what makes a drift a sentence instead of a scatter of unrelated
 * failures.
 */
async function expectOrdinaryMember(page: Page, email: string): Promise<void> {
  await expect(
    page,
    `${email} must be an ORDINARY member — nothing due, so signing in lands on /account.\n` +
      "Landing in /renew or /welcome means the required-action funnel has caught this fixture, and every spec that uses it as\n" +
      '"a member" is now testing the wizard instead. Check its current_period_end in src/db/seed.ts against the reminder\n' +
      "windows in src/lib/renewal-reminders.ts.\n" +
      "Repair: bun run test:db:clean --mine --drop && bun run db:worktree",
  ).toHaveURL(/\/account/);
}

/**
 * Logs in as a QUALIFIED member — role `member`, an active UK membership, and a
 * tier that carries a Find a therapist listing.
 *
 * The student's opposite number: `loginAsMember` cannot stand in for "an
 * ordinary member" everywhere, because the one thing a student may not do is
 * the thing every listing spec needs. Seeded opted out with no postcode,
 * exactly as the admin is, so a spec that needs them listed arranges it and
 * puts it back.
 * admin is, so a spec that needs them listed arranges it and puts it back.
 */
export async function loginAsQualifiedMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("qualified"), "harbour-qualified");
  await expectOrdinaryMember(page, mailbox("qualified"));
}

/**
 * Logs in as a LAPSED member — signed in, with a membership that has run out.
 *
 * 🛑 NO OTHER LOGIN CAN STAND IN FOR THIS ONE. Staff pass every gate on the
 * site by role, and `loginAsMember` passes them by holding an active
 * membership, so both of them prove a gate lets people IN. This fixture is the
 * only one that proves it keeps somebody out while they are signed in — the case
 * only one that proves it keeps somebody out while they are signed in — the case
 * `canReadMembersOnly`, the journal's `hasReadAccess` and the event recordings
 * all turn on.
 *
 * Lands on /account like any other member: they have an account, it is their
 * membership that has gone.
 */
export async function loginAsLapsedMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("lapsed"), "harbour-lapsed");
  // 🛑 THE FIXTURE IS THE WHOLE POINT, SO PROVE IT BEFORE HANDING IT OVER.
  //
  // Everything above is satisfied by ANY member who can sign in. If this
  // account's membership were ever seeded active — a tier slug changing, the
  // lapsed block's `hasLapsedMs.length === 0` guard skipping on a database that
  // already held a row, somebody renewing it to fix a different red — every
  // caller would keep passing while testing the exact thing they were written
  // to rule out: a gate letting somebody IN. A refusal spec that has stopped
  // being refused goes green, not red, which is why the check has to be here
  // and not in each caller.
  //
  // The membership card's tag is the state itself, rendered:
  // `deriveStatus` maps lapsed | cancelled to "Former member"
  // (src/lib/member-status.ts) and /account prints it beside the tier name.
  // Positive assertion, per journal-paywall-body.spec.ts — the spec goes red on
  // the fixture being wrong rather than green on it being absent.
  await expect(
    page.locator(".tag").getByText("Former member", { exact: true }),
    `loginAsLapsedMember: ${mailbox("lapsed")} must hold a membership that has RUN OUT, and /account must show it as "Former member".\n` +
      "It does not, so every spec using this login is proving nothing — a members-only gate cannot be shown to keep somebody out by a reader it is letting in.\n" +
      `Check: select status from memberships m join members mm on mm.id = m.member_id where mm.email = '${mailbox("lapsed")}' — it must say 'lapsed'.\n` +
      "Repair: bun run test:db:clean --mine --drop && bun run db:worktree",
  ).toBeVisible();
}

/**
 * Logs in as an OVERDUE member — Active, but past the end of the year they paid
 * for and inside the 30-day grace before the lapse sweep.
 *
 * 🛑 NEITHER `loginAsMember` NOR `loginAsLapsedMember` CAN STAND IN FOR THIS
 * ONE, and the difference is a single date. The seeded student is the same shape
 * — `manual`, no subscription, no card — with a FUTURE renewal date, so they are
 * asked to add a card; this member's date has gone, so there is no date to
 * anchor a subscription to and they are asked to renew instead
 * (`isOverdueRenewal`). The lapsed fixture is past the grace and so displays
 * as a former member, which is a third answer again.
 */
export async function loginAsOverdueMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("overdue"), "harbour-overdue");
  // A renewal that has run out draws the banner, never a redirect, so this
  // lands on the account card its callers are about.
  await expect(page).toHaveURL(/\/account/);
}

/**
 * The ANNUAL ROUND's three logins — `/renew`, the wizard's other mode.
 *
 * 🛑 THE PAYMENT STEP SAYS A DIFFERENT THING TO EACH OF THEM, which is why there
 * are three rather than one. No existing login is any of these shapes: the
 * qualified member has no card, the student's renewal is too far off for the
 * still-training question to be due, and nobody at all was on the Life tier.
 */

/**
 * Auto-renewing with a card on file. The confirmation case — Stripe will take
 * the money whether or not they open the page.
 *
 * The headline auto-renewing fixture sits inside its own window (seed.ts), so
 * every page they open carries the renewal banner.
 *
 * 🛑 IT DELIBERATELY DOES NOT CALL `clearRequiredAction`. Confirming a cycle
 * is a one-way door, and a helper must not spend a fixture's one-way state on a
 * spec that did not need it.
 */
export async function loginAsAutoRenewer(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("renew-auto"), "harbour-renew-auto");
}

/**
 * An auto-renewer with a live subscription and NOTHING DUE — the account card's
 * "Turn off auto-renewal" fixture.
 *
 * 🛑 IT IS NOT `loginAsAutoRenewer`, AND THE REASON IS A ONE-WAY DOOR. That
 * member is seeded ten days out, inside the fourteen-day auto window,
 * deliberately, so reaching `/account` as them means completing their annual
 * round, and confirming a cycle cannot be undone for the rest of the unsharded
 * run. `renew-annual.spec.ts` and `wizard-completion.spec.ts` spend that cycle.
 *
 * 🛑 AND THE TOGGLE NEEDS A SUBSCRIPTION. "Turn off auto-renewal" is drawn
 * only where `awaitsCard` is false, and an `auto` membership with nothing
 * charging it is asked for a payment card instead — correctly, since nothing
 * will collect it. The seeded admin is exactly that shape, so it cannot stand
 * in.
 *
 * So: 200 days out, past every offset in `lib/renewal-reminders.ts`, with a
 * subscription id no Stripe call is ever made against. Nothing else signs in as
 * this member.
 */
export async function loginAsSubscribedMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("subscribed"), "harbour-subscribed");
  await expectOrdinaryMember(page, mailbox("subscribed"));
}

/** A student inside the 30-day window, so the still-training question is due.
 *  Answering "finished" moves their tier and their price in the same journey. */
export async function loginAsFinishingStudent(page: Page): Promise<void> {
  // 🛑 NOT CLEARED HERE. Twenty days out on the manual cadence, so the funnel
  // does hold them. The one test that leaves the wizard (the tier move, which
  // ends on /account to prove the move was real) calls `clearRequiredAction`
  // itself when it needs to. Confirming a cycle is a one-way door for the whole
  // unsharded run, so spending it in the helper would spend it for every spec.
  await signInAndLand(page, mailbox("finishing"), "harbour-finishing");
}

/**
 * A student whose GRANTED free year is ending — model (ii), so no Stripe
 * customer, no subscription and no card anywhere.
 *
 * 🛑 NOT `loginAsFreeYearMember`'s fixture, and the difference is the only thing
 * that matters here: that one's free year is still running and deliberately far
 * outside the reminder window, so nothing is asked of them. This one's ends in
 * twenty days, which is the first time in their membership that money is asked
 * for at all.
 */
export async function loginAsFreeYearEndingMember(page: Page): Promise<void> {
  // 🛑 DELIBERATELY NOT CLEARED. Twenty days from the end of a granted free
  // year is inside the intro cadence's sixty, so this member sees the renewal
  // banner, which is what required-actions.spec.ts asserts.
  await signInAndLand(page, mailbox("freeyear-ending"), "harbour-freeyear-ending");
}

/**
 * A life member: granted, never billed, no renewal date at all — so the annual
 * round dates them off the anniversary of `started_at` and gives them no
 * payment step.
 *
 * 🛑 SAME CORRECTION AS `loginAsAutoRenewer`, from the other cause. This waited
 * on `**\/account` too, and passed because a life member could not be funnelled
 * at all: `lifeCycleEnd` rolls forward to the NEXT anniversary once this year's
 * has gone, so Margaret read as 348 days from an errand she was seventeen days
 * into. A life member with an unconfirmed cycle is due now (`renewalIsDue`), so
 * this waits on either landing — and, like the auto-renewer above, does NOT
 * clear the check: her spec walks wizard routes, which the funnel leaves alone.
 */
export async function loginAsLifeMember(page: Page): Promise<void> {
  await signInAndLand(page, mailbox("life"), "harbour-life");
}

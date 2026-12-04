# tests/e2e — Playwright against a seeded database

🛑 **WHICH DATABASE DEPENDS ON HOW YOU RAN IT, AND THE TWO ARE NOT THE SAME.**
`bun run verify` drops and re-seeds a database per e2e shard
(`harbour_e2e_<id>_s<N>`, `scripts/lib/e2e-database.ts`) before the suite and
points it there — so on the gate every run starts from the seed and nothing you
leave behind reaches the session's own dev server. A bare `bunx playwright test
<file>` still runs against your dev database, deliberately: iterating on one
spec against the server you already have open is the whole convenience.
**Neither excuses a spec from cleaning up.** The START sweep is what survives a
Ctrl-C that no `finally` reaches, litter from a timed-out spec still reaches
every LATER spec in the same run, and the ad-hoc path is where most specs are
actually written.

🛑 **A `test.skip` FAILS THE GATE UNLESS IT IS DECLARED.** Playwright exits 0
over a skip, so without that the verdict could not tell a suite that ran from
one that declined — and a test that skips itself on every run after its first,
as one that submits the finished accreditation cycle could, reads as green
indefinitely. The two skips declared in `scripts/lib/e2e-skips.ts`
need a production build, which only a bare run against `bun run dev` lacks.
**"There is no such row in this dataset" is not a reason to skip**: the seed is
fresh every gate, so that is a claim about the seed, and the answer is to arrange
the precondition through the API and assert the read-back.

- 🛑 **Arrange your own precondition at the START** (survives a Ctrl-C, which no
  `finally` can), **clean up in a `finally`, and ASSERT the cleanup response** —
  a bodyless `page.request.delete` without an `Origin` header 403s silently and
  the litter lands in a DIFFERENT spec. `ensureListed()` in `_auth.ts` is the
  house precedent.
- 🛑 **A PUT-BACK IN A `finally` HIDES WHERE A TIMED-OUT TEST STALLED.** Once a
  test runs out of time, Playwright refuses every page and request call it
  makes, so the put-back throws "Test timeout … exceeded" from its FIRST call,
  and that error REPLACES the one naming the step that used the time. Two
  load reds in October read as "a work-locations PATCH timed out" this way
  (`account-profile-no-silent-loss.spec.ts`: the PATCH was the put-back's), and
  `admin-emails.spec.ts` and `account-profile.spec.ts` blamed their own
  cleanups the same week. So **the line a timeout names may be the cleanup, not
  the stall**; and a put-back of a SEEDED row belongs in
  `test.afterEach`, which Playwright runs with a timeout of its own, so it
  completes and the report stays honest. All three specs named here do it.
- 🛑 **Better still, DON'T TOUCH A SEEDED ROW — create your own and delete
  it.** A restore is only as good as the run that reaches it, and it has to put
  back every place the value lives: an issue editor is BOTH
  `journal_issues.editors` and the `journal_issue_editors` rows
  `syncIssueEditors` projects from it, so a cleanup that fixes one leaves a half
  state. `admin-journal-issue.spec.ts` is the precedent — create, work,
  `finally` delete, and the FK cascade takes the children. **This is not
  tidiness.** A leaked “Edited by E2E Editor” on a seeded issue lands on the
  issue the journal screenshots are taken from, and from there on a page going
  out for a copy review.
- 🛑 **`waitForResponse` on a route that 303s is NOT waiting for the
  navigation** — and a bare `waitForLoadState()` does not rescue it, because it
  can settle against the page being navigated AWAY from. The response resolves
  on the redirect itself, while the browser is still going to the page it names,
  so the helper returns with a navigation IN FLIGHT and whatever the caller does
  next races it. **Wait for the URL it lands on** — `page.waitForURL(...)`,
  matching every outcome the route can redirect to, not just the happy one:
  `/api/account/listing`, for one, 303s to `?listing=saved`, `?optin=blocked`
  or `?error=`. The symptom is `page.goto: Navigation to ".../account/details"
  is interrupted by another navigation to ".../account?listing=saved"`,
  reported against the FIRST line of a test several calls away, because a
  helper (`reset()` in a `beforeEach`, say) left the redirect in the air. **The
  blamed line is not the guilty one**, which is what makes this expensive to
  read: the fix belongs in the helper that returned early, and it is arranging
  that helper's own state, never a reorder or a timeout on the caller.
  🛑 **AND THE FIX HAS TO REACH EVERY COPY OF THE HELPER.** The same
  `waitForResponse` + `waitForLoadState()` pair tends to live in several specs
  and in shared helpers (`_auth.ts`'s `ensureListed()` ends on `waitForURL`,
  as every copy should). A copy left behind fails in a different costume: the
  redirect lands after the NEXT `goto`, the browser is back on a page where the
  next control does not exist, and a `fill` waits out the whole 100-second
  budget for an element that is never coming. Again **the trace accuses the
  `fill`** and the guilty line is the helper several calls earlier. So when you
  fix a waiting helper, grep the suite for the shape and fix them all.
- 🛑 **A form that leaves the page takes its response body with it.** Chromium
  drops the body once the document has gone, so `waitForResponse(...)` then
  `res.json()` throws on a public form that sets `window.location` (the
  proposal form, `EventBooking.tsx`, `TwoFactorSetup.tsx`), and a `finally`
  whose cleanup then fails REPLACES the real error. Read the body in
  `page.route` before fulfilling, as `send()` in `propose-session.spec.ts`
  does. The admin island moves with react-router and keeps its document, so
  its `waitForResponse` + `.json()` reads are safe.
- **Wait for `data-row` before pressing a key** on any admin list — rows arrive
  from a client fetch, and a keypress in the empty gap is swallowed for good.
  `expect(page.locator("[data-row]").first()).toBeVisible()` first, and say so
  in the assertion message. 🛑 Below `lg` use **`toBeAttached`**, not
  `toBeVisible`: at phone width `[data-row]` is the HIDDEN copy (next bullet).
- 🛑 **Every admin list draws each row TWICE** — a card and a table row, one
  hidden by breakpoint rather than unmounted (§91) — and **source order puts
  the hidden card first**, so a bare `.first().click()` waits on a
  `display: none` element and reads exactly like the list failing to load. Match
  rows with **`adminRows()` in `_rows.ts`**, never a hand-typed href; its
  docstring names the lists it cannot serve. `[data-row]` stays single
  because `StackedCard` refuses the attribute ON PURPOSE — that decision is
  what keeps roughly eight existing assertions working, so don't "fix" the
  component by adding it.
  🛑 **AND IT IS NOT ONLY HREFS — ANY NAME THE CARD LEARNS DOUBLES.** The
  card's selection checkbox carries the same `aria-label="Select <title>"` as
  its table row, so a raw `page.locator('input[…]')` finds the hidden card's
  copy: `.check()` on a `display: none` input hangs and reads as a dead API,
  and a measurement takes the card's box instead of the row's. **`getByRole`
  is immune** — it drops what the accessibility tree hides. So: prefer a
  role locator; when the thing under test is deliberately invisible (a print
  assertion) a role locator cannot serve it, and the scope is `[data-row] …`,
  not `.first()`. **Before adding any attribute or accessible name to
  `StackedCard`, grep the suite for it** — the card is the second copy of every
  row on eight screens.
- **Expectations derive from the artefact, not memory** (docs/conventions.md,
  "Reality-check rule"): pin the file on disk, the real route, a captured
  payload — never a value typed from the same assumption as the code.
- **Prefer accessible names** — `getByRole`/`getByLabel`, never a placeholder
  (`getByPlaceholder("https://…")` can type a URL into the wrong box). If an
  element has no accessible name, give it one; that is a product fix.
- 🛑 **`getByLabel` MATCHES A SUBSTRING.** `getByLabel("Title")` also matches a
  field named "Filter by title or location…", so a `fill()` on a form opened
  over a list can type into the list's search box — which React then
  unmounts, taking the value with it. Pass `{ exact: true }` for a short name
  like "Title". On the product side, a placeholder mirrored into `aria-label`
  makes a NAME out of a glyph, an ellipsis and keyboard hints, which is why
  `ListSearchBar` takes an explicit `label` — if you add a control, name it,
  and keep the name short.
  🛑 **Changing an accessible name has TWO blast radii.** Specs that LOCATE by
  the name (`getByLabel`, `getByRole(…, { name })`) are the obvious half; specs
  that ASSERT the name (`toHaveAttribute("aria-label", …)`) are the half a
  sweep misses. Grep for both. And assert the RULE where you can — that
  the name carries none of the placeholder's glyph, ellipsis or keyboard hints —
  rather than pinning the string, which only re-pins whatever it says today.
- 🛑 **`bunx playwright test <file>` REUSES your own `bun run dev`, toolbar and
  all** — and the toolbar swallows clicks near the foot of the page, which reads
  as a broken control on an unmodified tree. `_global-setup.ts` stops the
  run and names the fix: kill the server, or restart it as
  `HARBOUR_NO_DEV_TOOLBAR=1 bun run dev`.
- A spec that fails in `bun run verify` but passes alone: read the failure
  screenshot before theorising about the seed (docs/conventions.md traps), and
  run `bun run box` before believing hook timeouts or exit 143.
- 🛑 **WAIT FOR THE ISLAND BEFORE CLICKING A CONTROL THAT ONLY WORKS ONCE IT
  HYDRATES.** A server-rendered button is **visible and enabled** while its
  React island is still loading, so Playwright judges it actionable, clicks it,
  and the click is **accepted and silently dropped**. Nothing errors; the
  assertion after it just fails, pointing at the state rather than the cause.
  **Wait on something that renders only after `mounted` is true** — for the
  booking panel that is the pinned bar,
  `page.locator('button[aria-controls="event-booking-panel"]')`. Use
  **`waitFor({ state: "attached" })`, not `visible`**, when the element is
  hidden at your viewport by a breakpoint (that bar is `lg:hidden`, so on
  desktop it is in the DOM and invisible). `toBeVisible()` on an SSR element
  proves nothing: it is there before hydration too.
- 🛑 **A pair of tests can hide this indefinitely, so fix the pattern, not the
  red one.** A test that clicks the Places stepper ONCE fails whenever the
  click beats hydration; a neighbour that clicks TWICE and asserts only
  `quantity > 1` passes whenever the second click lands after it — **passing
  at quantity 2 while asking for 3**. The green one is the more dangerous. If
  a click-driven test needs two clicks to be reliable, that is the bug
  reporting itself.
- 🛑 **A `page.request` DELETE IS REFUSED 403, AND AN UNASSERTED CLEANUP HIDES
  IT.** A bodyless request carries no `Origin`, so the CSRF check answers
  `Cross-site form submission forbidden` — while the POST that created the
  fixture passes, because Playwright sends an origin with a body. A `finally`
  that ignores the result then leaves every run's fixture behind, until a
  review screenshot photographs one. Send the header and **assert the status** —
  `page.request.delete(url, { headers: { origin: new URL(page.url()).origin } })`
  then `expect(res.status()).toBe(200)`. A cleanup nobody checks is a cleanup
  that does not happen.

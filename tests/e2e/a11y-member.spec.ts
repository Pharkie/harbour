import { createHash, randomBytes } from "node:crypto";

import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { withDb } from "./_db";
// From lib/, not the service: pure date arithmetic, and importing the service
// would open a database connection inside the Playwright process.
import { submittableRegistrationYear } from "../../src/lib/registration-cycle";
import { mailbox } from "../../src/lib/org";

// Signed-in member pages under axe, serious and critical only: the public
// sweep (a11y-public.spec.ts) never signs in, so nothing a member alone sees
// was under it. One desktop width, where the account menu shows its initials.
//
// The sessions are rows written here, not form sign-ins: these tests are about
// the pages, and a session row is what the sign-in itself writes
// (`createSession` in src/services/auth.ts, the token's SHA-256 as the id).

const QUALIFIED = mailbox("qualified");
// The seed's half-done UKCP renewal (src/db/seed-renewals.ts): no certificate,
// a supervisor still to confirm and a CPD activity with no evidence, so every
// upload box the renewal has is on the page.
const UKCP_DRAFT = "abdonie.vasseur@example.org";

test.use({ bypassCSP: true, viewport: { width: 1280, height: 900 } });

const sessionIds: string[] = [];
test.afterAll(() => withDb((sql) => sql`delete from sessions where id = any(${sessionIds})`));

async function signInAs(page: Page, email: string): Promise<void> {
  const token = randomBytes(24).toString("hex");
  const id = createHash("sha256").update(token).digest("hex");
  sessionIds.push(id);
  await withDb(
    (sql) => sql`insert into sessions (id, member_id, expires_at)
      select ${id}, id, now() + interval '1 hour' from members where lower(email) = ${email}`,
  );
  const url = new URL(test.info().project.use.baseURL ?? "http://localhost");
  await page.context().addCookies([{ name: "harbour_session", value: token, domain: url.hostname, path: "/" }]);
}

async function axe(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
    .disableRules(["region"])
    .analyze();
  return r.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

test("a member's own pages have no serious axe violations", async ({ page }) => {
  await signInAs(page, QUALIFIED);
  const paths = ["/account", "/account/details", "/account/profile", "/membership", "/renew/step/card", "/renew/step/details", "/renew/step/email"];
  for (const path of paths) {
    await page.goto(path);
    await expect(page, `${path} is a page this member reaches`).toHaveURL(new RegExp(path.replace(/\//g, "\\/")));
    expect(await axe(page), path).toEqual([]);
  }

  // The archive checker draws its filter chips once the island has loaded; a
  // zero count stays a readable chip.
  await page.goto("/journal/archive-checker");
  await expect(page.getByRole("button", { name: /^By me/ })).toBeVisible();
  expect(await axe(page), "/journal/archive-checker").toEqual([]);
});

test("every tab of a UKCP renewal has no serious axe violations", async ({ page }) => {
  await signInAs(page, UKCP_DRAFT);
  await page.goto(`/account/accreditation?year=${submittableRegistrationYear("june")}`);
  await expect(page.locator("[data-wizard]"), "the seeded draft is open for editing").toHaveCount(1);
  expect(await page.locator('input[type="file"]').count(), "the draft's upload boxes are on the page").toBeGreaterThanOrEqual(3);

  // Every panel shown at once, so one pass covers every tab, Review included.
  await page.locator("[data-tab-panel]").evaluateAll((els) => els.forEach((el) => el.classList.remove("wizard-step-hidden")));
  expect(await axe(page)).toEqual([]);
});

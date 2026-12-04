import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Staff get a member back into their account by issuing a link the member
// completes themselves; there is no staff-set password. The journey is the copy
// route, which works without email: staff copy the link, the member opens it,
// chooses their own password and signs in with it. Audit and invalidation are
// tests/integration/admin-reset-link.

const FIXTURE_EMAIL = "reset.link.fixture@example.org";
const CHOSEN = "chosen-by-the-member-9";

// The fixture's renewal is months out, so the required-action funnel does not
// send the member to the renewal wizard when they sign in.
const NOT_DUE_FOR_MONTHS = () => new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function fixture(page: Page, baseURL: string): Promise<string> {
  const email = FIXTURE_EMAIL;
  const renewalDate = NOT_DUE_FOR_MONTHS();
  const found = ((await (await page.request.get(`/api/members?q=${encodeURIComponent(email)}`)).json()).members ?? []) as { id: string; email?: string }[];
  const hit = found.find((m) => m.email === email);
  // Repaired as well as created: a local database keeps earlier runs' rows.
  if (hit) {
    const patch = await page.request.patch(`/api/members/${hit.id}`, { data: { renewalDate }, headers: { origin: baseURL } });
    expect(patch.ok(), "putting this fixture's renewal date back out of the funnel's reach").toBeTruthy();
    return hit.id;
  }
  const res = await page.request.post("/api/members", {
    data: { name: "Reset Fixture", email, tierSlug: "uk-member", status: "active", renewalDate },
    headers: { origin: baseURL },
  });
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

test("staff issue a reset link; the member sets their own password with it", async ({ page, context, baseURL }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await loginAsAdmin(page);
  const id = await fixture(page, baseURL ?? "");
  await page.goto(`/admin/people/${id}`);

  await expect(page.getByRole("heading", { name: "Sign-in", exact: true })).toBeVisible();

  // No staff-set password: no Set password, no Generate.
  await expect(page.getByRole("button", { name: "Set password" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Generate" })).toHaveCount(0);

  // Copy is not confirmed: the click copies, and opens no dialog.
  await page.getByRole("button", { name: "Copy password reset link" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toContain("/reset-password/");

  // The link opens the account, so it is on neither the screen nor the URL.
  await expect(page.getByText(link)).toHaveCount(0);
  expect(page.url()).not.toContain("reset-password");

  // The member's half, in a clean context: they are not the signed-in admin.
  const memberPage = await (await page.context().browser()!.newContext()).newPage();
  await memberPage.goto(link);
  await memberPage.locator('input[name="next"]').fill(CHOSEN);
  await memberPage.locator('input[name="confirm"]').fill(CHOSEN);
  await memberPage.getByRole("button", { name: "Set new password" }).click();

  await memberPage.goto("/sign-in");
  await memberPage.getByLabel("Email").fill(FIXTURE_EMAIL);
  await memberPage.getByLabel("Password").fill(CHOSEN);
  await memberPage.getByRole("button", { name: "Sign in" }).click();
  // They land on their own account, with no forced change-password step.
  await expect(memberPage).toHaveURL(/\/account/);
  await expect(memberPage.getByText(/change your password/i)).toHaveCount(0);

  // A used link is spent: it opens on the invalid message, with no form.
  await memberPage.goto(link);
  await expect(memberPage.getByText(/invalid or has expired/i)).toBeVisible();
  await expect(memberPage.locator('input[name="next"]')).toHaveCount(0);
  await memberPage.context().close();

  // Send, confirmed, hands focus back to its opener, which stays focusable
  // while the request runs. Last, because a send kills the copied link.
  const opener = page.getByRole("button", { name: "Send password reset link" });
  await opener.click();
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(opener, "focus returns to the opener once the send has run, not to the page").toBeFocused();
});

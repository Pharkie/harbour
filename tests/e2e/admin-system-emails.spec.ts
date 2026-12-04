import { expect, test, type Page } from "@playwright/test";

import { SEEDED_ADMIN_EMAIL, loginAsAdmin } from "./_auth";

// System emails: the office rewords one and sees it in the preview, and sends
// itself a test. SES is unconfigured on the e2e server, so a test send runs the
// render and send path and reports the plain failure line.

test.beforeEach(async ({ page }) => loginAsAdmin(page));

/** Put a system email back on its built-in copy. A bodyless DELETE needs the
 *  Origin header, or the middleware refuses it with 403. */
async function resetSystemEmailCopy(page: Page, key: string, baseURL: string): Promise<void> {
  const res = await page.request.delete(`/api/system-emails/${key}/copy`, { headers: { origin: new URL(baseURL).origin } });
  expect(res.ok(), `resetting ${key} copy: HTTP ${res.status()}`).toBeTruthy();
}

test("a system email is reworded, the preview follows, and Reset puts the built-in copy back", async ({ page, baseURL }) => {
  await resetSystemEmailCopy(page, "password-reset", baseURL!);
  try {
    await page.goto("/admin/emails/system/password-reset");
    await expect(page.getByRole("heading", { name: "Password reset" })).toBeVisible();
    const frame = page.frameLocator('iframe[title="System email preview"]');
    await expect(frame.getByText("Reset your password", { exact: true })).toBeVisible();

    await page.getByLabel("Heading").fill("Set a new account password");
    await page.getByRole("button", { name: "Save copy" }).click();
    await expect(frame.getByText("Set a new account password", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Reset to default" }).click();
    await expect(frame.getByText("Reset your password", { exact: true })).toBeVisible();
  } finally {
    await resetSystemEmailCopy(page, "password-reset", baseURL!);
  }
});

test("a test of the event reminder goes to the picked recipients, and an unsent test says so", async ({ page }) => {
  await page.goto("/admin/emails/system/event-reminder");
  await expect(page.getByRole("heading", { name: "Event booking reminder" })).toBeVisible();
  // It previews a real event, chosen above the preview.
  await expect(page.getByRole("combobox", { name: "Event to preview" })).toBeVisible();

  // The signed-in person is already a recipient; anyone else is added by member
  // search or by typing an address.
  await expect(page.getByText(`you (${SEEDED_ADMIN_EMAIL})`)).toBeVisible();
  const picker = page.getByPlaceholder("+ Add a recipient…");
  await picker.fill("tester@example.org");
  await picker.press("Enter");
  await expect(page.getByText("tester@example.org")).toBeVisible();

  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("Couldn’t send the test.")).toBeVisible();
  await expect(page.getByText(/sending is off|until SES/i)).toHaveCount(0);
});

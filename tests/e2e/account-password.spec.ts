import { randomBytes, randomUUID, scryptSync } from "node:crypto";

import { expect, test } from "@playwright/test";
import { signInThroughTheForm } from "./_auth";
import { fromFreshAddress } from "./_client-address";
import { withDb } from "./_db";

test("a signed-in person without a password can reach the emailed password link form", async ({ page }) => {
  const email = `passwordless-${randomUUID()}@example.org`;
  const password = `fixture-${randomUUID()}`;
  const salt = randomBytes(16).toString("hex");
  const hashedPassword = `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
  try {
    await withDb(async (sql) => {
      const [member] = await sql<{ id: string }[]>`
        insert into members (email, first_name, last_name, full_name)
        values (${email}, 'Passwordless', 'Fixture', 'Passwordless Fixture') returning id`;
      await sql`insert into auth_credentials (member_id, type, hashed_password)
        values (${member!.id}, 'password', ${hashedPassword})`;
    });
    await fromFreshAddress(page);
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/account$/);

    // The synthetic member has a real signed-in session. Remove only their
    // disposable password to arrange the passwordless account state.
    const removed = await withDb((sql) => sql`
      delete from auth_credentials where type = 'password'
        and member_id = (select id from members where email = ${email}) returning id`);
    expect(removed).toHaveLength(1);

    await page.goto("/account/details");
    await expect(page.getByRole("heading", { name: "Account details" })).toBeVisible();
    await expect(page.locator("[data-open-password]")).toHaveCount(0);
    await expect(page.locator("[data-password-dialog]")).toHaveCount(0);
    await page.getByRole("link", { name: "Set password…" }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    // The page carries their address, so no cache keeps it.
    expect((await page.reload())!.headers()["cache-control"]).toBe("private, no-store");
    await expect(page.getByRole("heading", { name: "Set a password" })).toBeVisible();
    await expect(page.getByText(`We’ll email a link to ${email}.`)).toBeVisible();
    const form = page.locator('form[action="/api/auth/forgot-password"]');
    await expect(form.locator('input[name="email"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Back to sign in/ })).toHaveCount(0);
    await form.getByRole("button", { name: "Send the link" }).click();
    await expect(page.getByText(`We’re emailing a link to ${email}.`)).toBeVisible();
    await page.goto("/forgot-password?error=limit");
    await expect(page.getByText("You’ve asked for a link several times. Please try again later.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send the link" })).toHaveCount(0);
  } finally {
    await withDb((sql) => sql`delete from members where email = ${email}`);
  }
});

test("a signed-in person with a password can still open the change form", async ({ page }) => {
  await signInThroughTheForm(page);
  await page.goto("/account/details");
  await expect(page.getByRole("heading", { name: "Account details" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Set password…" })).toHaveCount(0);
  await page.getByRole("button", { name: "Change password…" }).click();
  const form = page.locator('form[action="/api/account/password"]');
  await expect(form.getByLabel("Current password")).toBeVisible();
  await expect(form.getByLabel("New password", { exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Keep my password" }).click();
  await expect(form).not.toBeVisible();
  await page.goto("/forgot-password");
  await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("link", { name: /Back to sign in/ })).toBeVisible();
});

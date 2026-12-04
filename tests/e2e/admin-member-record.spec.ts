import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Editing a member, as the office does it: find them on the People list, open
// the record, change their contact details and save. The edit is a draft until
// Save, and leaving one with changes in it asks first.
//
// Its own member, never a seeded one: these tests type into the record, and a
// seeded row is read by other specs. Arranged at the START (which survives a
// killed run, as no `finally` can) and put back to the same name and phone.

const FIXTURE_EMAIL = "edith.marlow@example.org";
const NAME = "Edith Marlow";
const PHONE = "01632 960001";

async function fixture(page: Page, baseURL: string): Promise<string> {
  const found = ((await (await page.request.get(`/api/members?q=${encodeURIComponent(FIXTURE_EMAIL)}`)).json()).members ?? []) as { id: string; email?: string }[];
  const hit = found.find((m) => m.email === FIXTURE_EMAIL);
  if (hit) {
    const reset = await page.request.patch(`/api/members/${hit.id}`, { data: { name: NAME, phone: PHONE }, headers: { origin: baseURL } });
    expect(reset.ok(), `resetting the fixture: ${reset.status()}`).toBeTruthy();
    return hit.id;
  }
  const res = await page.request.post("/api/members", {
    data: { name: NAME, email: FIXTURE_EMAIL, phone: PHONE, tierSlug: "uk-member", status: "active" },
    headers: { origin: baseURL },
  });
  expect(res.ok(), `creating the fixture: ${res.status()} ${await res.text()}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/** The record's field labels exist only once the record has arrived. */
const recordLoaded = (page: Page) => expect(page.locator("[data-rec-field-label]").first()).toBeVisible({ timeout: 20000 });

test("staff find a member, edit their contact details, and the save holds", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  const id = await fixture(page, baseURL ?? "");

  await page.goto("/admin");
  const search = page.getByLabel("Filter people");
  await search.fill(FIXTURE_EMAIL);
  await expect(page.locator("[data-row]")).toHaveCount(1);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/admin/people/${id}$`));
  await recordLoaded(page);

  const panel = page.getByRole("tabpanel");
  await panel.getByRole("button", { name: "Edit…" }).click();
  await panel.getByRole("textbox", { name: "Name", exact: true }).fill("Edith Marlow-Hayes");
  await panel.getByRole("textbox", { name: "Phone", exact: true }).fill("01632 960999");
  await page.getByRole("button", { name: "Save contact details" }).click();
  await expect(page.getByRole("button", { name: /Saved/ })).toBeVisible({ timeout: 15000 });

  const { member } = (await (await page.request.get(`/api/members/${id}`)).json()) as { member: { name: string; phone: string | null } };
  expect(member.name).toBe("Edith Marlow-Hayes");
  expect(member.phone).toBe("01632 960999");

  await page.reload();
  await recordLoaded(page);
  await expect(page.getByRole("heading", { name: "Edith Marlow-Hayes" })).toBeVisible();
  await expect(page.getByRole("tabpanel")).toContainText("01632 960999");
});

test("leaving an edit with changes asks first: Keep editing keeps them, Discard throws them away", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  const id = await fixture(page, baseURL ?? "");
  await page.goto(`/admin/people/${id}`);
  await recordLoaded(page);

  const panel = page.getByRole("tabpanel");
  await panel.getByRole("button", { name: "Edit…" }).click();
  const town = panel.getByRole("textbox", { name: "Town or city", exact: true });
  await town.fill("Aberystwyth");
  await panel.getByRole("button", { name: "Cancel" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Discard your changes to Contact details?");
  await expect(dialog.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(town).toHaveValue("Aberystwyth");

  await panel.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).not.toContainText("Aberystwyth");

  // Nothing was saved: re-opening starts from the record.
  await panel.getByRole("button", { name: "Edit…" }).click();
  await expect(panel.getByRole("textbox", { name: "Town or city", exact: true })).not.toHaveValue("Aberystwyth");
  // With nothing changed, leaving closes without asking.
  await panel.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Edit…" })).toBeVisible();
});

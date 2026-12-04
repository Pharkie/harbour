import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Adding a person: the form asks name, email and whether they are a member,
// says what is missing, and creates the record. The write paths (filing state,
// the route's whitelist) are tests/integration/create-person-route.
//
// It erases the person it adds, through the office's own erase
// (POST /api/members/[id]/filing, action "erase"), and sweeps any a killed run
// left behind at the start.

/** The addresses this spec mints, and only those. Tight enough that a sweep
 *  cannot reach a real person who happens to be on example.com. */
const E2E_PERSON_EMAIL = /^new\.person\.\d+@example\.com$/;

/**
 * Erase one person and read back the 404. The typed name is the erase dialog's
 * confirmation, compared against `first last`. Soft, because it also runs in a
 * `finally`, where a hard throw would hide the failure that sent us there.
 */
async function erasePerson(page: Page, baseURL: string, id: string, typedName: string): Promise<void> {
  // Erasure refuses a live membership, and Add person makes one by default,
  // so it is lapsed first. A contact has none, and this changes nothing.
  const lapsed = await page.request.patch(`/api/members/${id}`, { data: { storedStatus: "lapsed" }, headers: { origin: new URL(baseURL).origin } });
  expect.soft(lapsed.ok() || lapsed.status() === 404, `lapsing ${typedName} (${id}): HTTP ${lapsed.status()}`).toBeTruthy();
  const res = await page.request.post(`/api/members/${id}/filing`, {
    data: { action: "erase", typedName },
    headers: { origin: new URL(baseURL).origin },
  });
  const body = await res.text();
  expect.soft(res.ok(), `erasing ${typedName} (${id}): HTTP ${res.status()} ${body}`).toBeTruthy();
  expect.soft((await page.request.get(`/api/members/${id}`)).status(), `${typedName} should be gone from the server, not just off the screen`).toBe(404);
}

/** Erase whatever earlier runs left behind, at the start. */
async function sweepAddedPeople(page: Page, baseURL: string): Promise<void> {
  const res = await page.request.get("/api/members");
  expect(res.ok(), `listing People to sweep this spec's leftovers: HTTP ${res.status()}`).toBeTruthy();
  const { members } = (await res.json()) as { members: { id: string; email: string; first: string; last: string }[] };
  for (const m of members) {
    if (E2E_PERSON_EMAIL.test(m.email)) await erasePerson(page, baseURL, m.id, `${m.first} ${m.last}`.trim());
  }
}

test("Add person asks name, email and what they are, says what is missing, and creates the record", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  await sweepAddedPeople(page, baseURL!);
  await page.goto("/admin");
  await page.getByRole("link", { name: "Add person", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/people\/new/);
  await expect(page.getByRole("heading", { name: "Add a person" })).toBeVisible();

  // Member is the default; "Not a member" takes the membership fields away.
  const kind = page.getByLabel("They are", { exact: true });
  await expect(kind).toHaveValue("member");
  await expect(page.getByText("Tier", { exact: true })).toBeVisible();
  await kind.selectOption({ label: "Not a member" });
  await expect(page.getByText("Tier", { exact: true })).toHaveCount(0);
  await kind.selectOption({ label: "Member of the Society" });

  // Pressing it empty names the missing field and puts the cursor in it.
  const add = page.getByRole("button", { name: "Add person" });
  await add.click();
  await expect(page.getByRole("alert")).toHaveText("A person needs a name.");
  await expect(page.getByLabel("Name", { exact: true })).toBeFocused();

  await page.getByLabel("Name", { exact: true }).fill("Amara Okonkwo-Bello");
  await page.getByLabel("Email", { exact: true }).fill("bad");
  await add.click();
  await expect(page.getByRole("alert")).toHaveText("A valid email address is required.");
  await expect(page.getByLabel("Email", { exact: true })).toBeFocused();
  await expect(page).toHaveURL(/\/admin\/people\/new/);

  await page.getByLabel("Email", { exact: true }).fill(`new.person.${Date.now()}@example.com`);
  // The id comes off the create's own response, so the erase below still runs
  // if the record page is slow to paint.
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/members") && r.request().method() === "POST"),
    add.click(),
  ]);
  expect(created.ok(), `POST /api/members: HTTP ${created.status()}`).toBeTruthy();
  const { id } = (await created.json()) as { id: string };

  try {
    await expect(page).toHaveURL(/\/admin\/people\/[0-9a-f-]{36}/, { timeout: 20000 });
    // The name survives the round trip whole, two-part surname included.
    await expect(page.getByRole("heading", { name: "Amara Okonkwo-Bello" })).toBeVisible({ timeout: 20000 });
  } finally {
    await erasePerson(page, baseURL!, id, "Amara Okonkwo-Bello");
  }
});

test("Add person gives several roles at once, as the record's Harbour access does", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  await sweepAddedPeople(page, baseURL!);
  await page.goto("/admin/people/new");
  await expect(page.getByRole("heading", { name: "Add a person" })).toBeVisible();

  // Nothing ticked is a member with no access, the default.
  const access = page.getByRole("group", { name: "Harbour access" });
  await expect(access.getByRole("checkbox")).not.toHaveCount(0);
  await expect(access.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await access.getByRole("checkbox", { name: "Events admin" }).check();
  await access.getByRole("checkbox", { name: "Treasurer" }).check();

  await page.getByLabel("Name", { exact: true }).fill("Tomasz Wilk-Ferreira");
  await page.getByLabel("Email", { exact: true }).fill(`new.person.${Date.now()}@example.com`);
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/members") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Add person" }).click(),
  ]);
  expect(created.ok(), `POST /api/members: HTTP ${created.status()}`).toBeTruthy();
  const { id } = (await created.json()) as { id: string };

  try {
    // Both roles, read back off the record the office opens next.
    const record = await page.request.get(`/api/members/${id}`);
    expect(record.ok(), `GET /api/members/${id}: HTTP ${record.status()}`).toBeTruthy();
    const { member } = (await record.json()) as { member: { roles: string[] } };
    expect([...member.roles].sort()).toEqual(["events_admin", "treasurer"]);
    await expect(page.getByRole("heading", { name: "Tomasz Wilk-Ferreira" })).toBeVisible({ timeout: 20000 });
  } finally {
    await erasePerson(page, baseURL!, id, "Tomasz Wilk-Ferreira");
  }
});

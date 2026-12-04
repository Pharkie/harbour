import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// The office moves a member to another tier from their record. The tier moves at
// once and the renewal date stays where it was, because the new rate is charged
// from the next renewal (tests/integration/tier-change.integration.test.ts).
//
// A member of the spec's own, never a seeded one. There is no DELETE on
// /api/members, so it is found or made, and put back on UK member with a known
// renewal date at the start and again in the `finally`.

const EMAIL = "tier-change.fixture@example.org";
const RENEWS = "2027-03-31";

type Member = { id: string; tierSlug: string | null; renewalDate: string };

const originOf = (page: Page) => new URL(page.url()).origin;

async function readMember(page: Page, id: string): Promise<Member> {
  const r = await page.request.get(`/api/members/${id}`);
  expect(r.status(), `GET /api/members/${id}`).toBe(200);
  return ((await r.json()) as { member: Member }).member;
}

/** Back on UK member, renewing on `RENEWS`, asserted by reading the record back. */
async function putBackOnUk(page: Page, id: string): Promise<void> {
  const origin = originOf(page);
  const moved = await page.request.post(`/api/members/${id}/tier`, { headers: { origin }, data: { toSlug: "uk-member" } });
  // 400 "They're already on that tier" is as good an outcome as a move.
  expect([200, 400], `putting ${EMAIL} on UK member`).toContain(moved.status());
  const dated = await page.request.patch(`/api/members/${id}`, { headers: { origin }, data: { renewalDate: RENEWS } });
  expect(dated.ok(), `setting ${EMAIL}'s renewal date: ${dated.status()}`).toBe(true);
  expect(await readMember(page, id)).toMatchObject({ tierSlug: "uk-member", renewalDate: RENEWS });
}

test("Change tier moves a member to another tier and keeps their renewal date", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = originOf(page);

  const found = await page.request.get(`/api/members?q=${encodeURIComponent(EMAIL)}`);
  expect(found.ok(), `finding ${EMAIL}: ${found.status()}`).toBe(true);
  let id = (((await found.json()) as { members?: { id: string; email: string }[] }).members ?? []).find((m) => m.email === EMAIL)?.id;
  if (!id) {
    const made = await page.request.post("/api/members", {
      headers: { origin },
      data: { email: EMAIL, name: "Tier Change", tierSlug: "uk-member", status: "active" },
    });
    expect(made.ok(), `creating ${EMAIL}: ${made.status()} ${await made.text()}`).toBe(true);
    id = ((await made.json()) as { id: string }).id;
  }
  await putBackOnUk(page, id);

  try {
    await page.goto(`/admin/people/${id}?tab=membership`);
    // The record draws its organiser picker first, which is slow on a big seed.
    await page.getByRole("button", { name: "Change tier…" }).click({ timeout: 20_000 });

    const change = page.getByRole("button", { name: "Change tier", exact: true });
    await expect(change, "nothing moves until a tier is chosen").toBeDisabled();
    await page.getByRole("radiogroup", { name: "Move to" }).getByRole("radio", { name: "International member" }).check();
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/members/${id}/tier`) && r.request().method() === "POST" && r.ok()),
      change.click(),
    ]);
    await expect(change).toHaveCount(0);
    await expect(page.getByRole("tabpanel")).toContainText("International member");

    expect(await readMember(page, id), "the tier moved and the renewal date did not").toMatchObject({ tierSlug: "intl-member", renewalDate: RENEWS });
  } finally {
    await putBackOnUk(page, id);
  }
});

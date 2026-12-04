import { expect, test, type Page, type Response } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
// From lib/, not the service: pure date arithmetic, so importing it here doesn't
// open a database connection inside the Playwright process.
import { currentRegistrationYear } from "../../src/lib/registration-cycle";

// The Registration Officer's side of a UKCP renewal: the queue is reached from
// People, and on a member's renewal the officer adds a PRIVATE note and a SHARED
// item with a file. The member then sees only the shared one, read-only, on
// their own /account/accreditation.
//
// The seeded admin is staff (people:write) and a UKCP-registrant member, so one
// login plays both roles on its own record. It uses the cycle in progress, which
// cannot be submitted until it ends, so it is always a draft or absent and never
// locked by account-accreditation.spec.ts, which walks the finished cycle.

type AdminItems = { submission: { adminItems: { id: string; body: string }[] } };

/**
 * Delete the admin's renewal for `year` through the member's own delete-draft
 * route, when there is one. Run at the start, so the page offers Start renewal,
 * and in a `finally`, so nothing is left for the next run. The seed holds none.
 */
async function deleteDraft(page: Page, year: number, origin: string): Promise<void> {
  await page.goto(`/account/accreditation?year=${year}`);
  const draftId = page.locator('[data-delete-dialog] input[name="submissionId"]');
  if ((await draftId.count()) === 0) return;
  const res = await page.request.post("/api/account/accreditation", {
    form: { action: "delete-draft", submissionId: (await draftId.getAttribute("value"))!, year: String(year), confirm: "delete" },
    headers: { origin },
    maxRedirects: 0,
  });
  expect(res.status(), "delete-draft answers with a redirect").toBe(303);
  expect(res.headers().location, `the ${year} draft is deleted`).toContain("deleted=1");
}

test("officer notes: private stay internal, shared show on the member's renewal read-only", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = new URL(page.url()).origin;

  const run = String(Date.now());
  const PRIVATE_NOTE = `E2E private officer note ${run}`;
  const SHARED_NOTE = `E2E shared item, cert filed on the member's behalf ${run}`;
  const YEAR = currentRegistrationYear("june");

  // The admin's own id is read off the account-details photo form, which always
  // posts to /api/members/<id>/photo, rather than searched for in People.
  await page.goto("/account/details");
  const photoAction = await page.locator("form[data-photo-form]").getAttribute("action");
  const meId = photoAction!.split("/")[3];

  const added: string[] = [];
  const itemIdFor = async (res: Response, body: string) => {
    const item = ((await res.json()) as AdminItems).submission.adminItems.find((i) => i.body === body);
    expect(item, `the added item "${body}" is in the response`).toBeTruthy();
    added.push(item!.id);
  };

  await deleteDraft(page, YEAR, origin);
  try {
    // A renewal for the year, started from nothing.
    await page.goto(`/account/accreditation?year=${YEAR}`);
    const start = page.getByRole("button", { name: "Start renewal" });
    await expect(start, `with no ${YEAR} renewal on file, the page offers to start one`).toBeVisible();
    await start.click();
    await expect(page.locator("[data-wizard]"), "the renewal is open for editing").toHaveCount(1);

    // The queue is a People link, not a primary-nav tab.
    await page.goto("/admin");
    await Promise.all([page.waitForResponse((r) => r.url().includes("/api/accreditation/queue")), page.getByRole("link", { name: "UKCP renewals" }).click()]);
    await page.waitForURL(/\/renewals$/);
    await expect(page.getByPlaceholder(/Filter by member/)).toBeVisible();

    await page.goto(`/admin/people/${meId}/renewals/${YEAR}`);
    const noteBox = page.getByPlaceholder(/Add a note, or describe a file/);
    await expect(noteBox).toBeVisible();

    // A private note: "Share with the member" left unticked.
    await noteBox.fill(PRIVATE_NOTE);
    const [privateRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/admin-items") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Add note" }).click(),
    ]);
    await itemIdFor(privateRes, PRIVATE_NOTE);
    await expect(page.getByText(PRIVATE_NOTE)).toBeVisible();

    // A shared item with a file.
    await noteBox.fill(SHARED_NOTE);
    await page.getByRole("checkbox", { name: /Share with the member/ }).check();
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF", "utf8");
    await page.locator('input[type="file"]').setInputFiles({ name: "officer-cert.pdf", mimeType: "application/pdf", buffer: pdf });
    const [sharedRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/admin-items") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Add (shared)" }).click(),
    ]);
    await itemIdFor(sharedRes, SHARED_NOTE);

    // The shared item shows with its file, and the file serves as a PDF.
    await expect(page.getByText(SHARED_NOTE)).toBeVisible();
    const fileLink = page.getByRole("link", { name: /officer-cert\.pdf/ }).first();
    const served = await page.request.get((await fileLink.getAttribute("href")) ?? "");
    expect(served.ok()).toBeTruthy();
    expect(served.headers()["content-type"]).toContain("application/pdf");

    // The member's own renewal shows the shared item, and never the private one.
    await page.goto(`/account/accreditation?year=${YEAR}`);
    await expect(page.getByText("Added by the Registration Officer")).toBeVisible();
    await expect(page.getByText(SHARED_NOTE)).toBeVisible();
    await expect(page.getByText(PRIVATE_NOTE)).toHaveCount(0);
  } finally {
    // The items first: deleting the draft takes their rows but not the file.
    for (const id of added) {
      const del = await page.request.delete(`/api/accreditation/admin-item/${id}`, { headers: { origin } });
      expect(del.status(), `cleanup: DELETE admin item ${id}`).toBe(200);
    }
    await deleteDraft(page, YEAR, origin);
  }
});

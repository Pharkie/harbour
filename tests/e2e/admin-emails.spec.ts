import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// A campaign, end to end: composed with a live preview, saved as a draft, sent
// as a test, approved, sent live, and stopped.
//
// Nothing here reaches AWS. SES has no credentials on the e2e server, so
// `sendSes` answers `not_configured` and leaves every recipient row queued: the
// campaign really enters `sending` and the sender really runs, with nothing
// leaving. Every campaign this file makes is removed in an `afterEach`, because
// one left sending puts the progress ring on every other spec's admin header.

test.beforeEach(async ({ page }) => loginAsAdmin(page));

const SPEC_SUBJECT = /^Spec campaign \d{13}$/;
const mintSubject = () => `Spec campaign ${Date.now()}`;

type Campaign = { id: string; subject: string; status: string };

/** A bodyless POST or DELETE needs the Origin header, or the middleware's CSRF
 *  check refuses it with 403 before the handler runs. */
const originHeaders = (baseURL: string) => ({ origin: new URL(baseURL).origin });

async function listCampaigns(page: Page): Promise<Campaign[]> {
  const res = await page.request.get("/api/campaigns");
  expect(res.ok(), `GET /api/campaigns: HTTP ${res.status()}`).toBeTruthy();
  return ((await res.json()) as { campaigns: Campaign[] }).campaigns;
}

async function statusOf(page: Page, id: string): Promise<string> {
  const found = (await listCampaigns(page)).find((c) => c.id === id);
  expect(found, `campaign ${id} is no longer listed`).toBeTruthy();
  return found!.status;
}

/** A draft that sends to exactly one person, with the marketing gate off: the
 *  drain paces itself at one a second with no credentials, so a bigger audience
 *  would make every test wait it out. */
async function arrangeDraft(page: Page, baseURL: string): Promise<{ id: string; subject: string }> {
  const membersRes = await page.request.get("/api/members");
  expect(membersRes.ok(), `GET /api/members: HTTP ${membersRes.status()}`).toBeTruthy();
  const { members } = (await membersRes.json()) as { members: { id: string; email?: string | null }[] };
  const recipient = members.find((m) => m.email);
  expect(recipient, "the seed must contain at least one person with an email address").toBeTruthy();

  const subject = mintSubject();
  const res = await page.request.post("/api/campaigns", {
    headers: originHeaders(baseURL),
    data: {
      subject,
      blocks: [{ type: "text", text: "A body, so the send gate has content to pass." }],
      audienceKey: "members",
      audienceMemberIds: [recipient!.id],
      respectOptOut: false,
    },
  });
  expect(res.ok(), `POST /api/campaigns: HTTP ${res.status()} ${await res.text()}`).toBeTruthy();
  const { id } = (await res.json()) as { id: string };
  return { id, subject };
}

/** Cancel the campaign if it is under way, then delete it. Soft, so a failed
 *  delete is reported beside the test's own failure rather than in its place. */
async function cleanUp(page: Page, baseURL: string, id: string): Promise<void> {
  const listed = (await listCampaigns(page)).find((c) => c.id === id);
  if (!listed) return;
  if (["starting", "sending", "paused"].includes(listed.status)) {
    await page.request.post(`/api/campaigns/${id}/cancel`, { data: {}, headers: originHeaders(baseURL) });
  }
  const res = await page.request.delete(`/api/campaigns/${id}`, { data: {}, headers: originHeaders(baseURL) });
  expect.soft(res.ok(), `deleting campaign ${id}: HTTP ${res.status()} ${await res.text()}`).toBeTruthy();
}

/** Campaigns an interrupted earlier run left behind, removed at the start. */
async function sweep(page: Page, baseURL: string): Promise<void> {
  for (const c of await listCampaigns(page)) {
    if (SPEC_SUBJECT.test(c.subject)) await cleanUp(page, baseURL, c.id);
  }
}

/**
 * 🛑 THE CLEAN-UP IS A HOOK, NOT A `finally`. Once a test runs out of time,
 * Playwright refuses every page and request call it makes, so a clean-up in a
 * `finally` throws "Test timeout … exceeded" from its own first call, and that
 * error REPLACES the one naming the step that used the time. `afterEach` gets a
 * timeout of its own, so the campaign is removed and the error stays where it
 * happened.
 */
let toClean: string | undefined;
test.afterEach(async ({ page, baseURL }) => {
  const id = toClean;
  toClean = undefined;
  if (id) await cleanUp(page, baseURL!, id);
});

const ring = (page: Page) => page.locator("[data-send-ring]");
const panel = (page: Page) => page.locator("#send-progress-panel");

/** The header polls every two seconds, so a status is waited for, not read. */
async function expectRingStatus(page: Page, status: string): Promise<void> {
  await expect(ring(page), `the ring should be showing a ${status} send`).toHaveAttribute("data-send-status", status, { timeout: 15_000 });
}

test("a campaign is composed with a live preview, and saved as a draft that reopens", async ({ page, baseURL }) => {
  await sweep(page, baseURL!);
  await page.goto("/admin/emails");
  await page.getByRole("button", { name: "+ New campaign" }).click();
  await expect(page).toHaveURL(/\/admin\/emails\/new$/);

  const subject = mintSubject();
  await page.getByPlaceholder("e.g. June newsletter").fill(subject);
  await page.getByRole("button", { name: "+ Heading", exact: true }).click();
  await page.getByPlaceholder("Section heading…").fill("This month at the Society");
  await page.getByRole("button", { name: "+ Text", exact: true }).click();
  await page.getByRole("textbox", { name: "Paragraph text" }).fill("Join us in May for an afternoon of dialogue.");

  const frame = page.frameLocator('iframe[title="Email preview"]');
  await expect(frame.getByText(subject)).toBeVisible();
  await expect(frame.getByText("This month at the Society")).toBeVisible();
  await expect(frame.getByText("Join us in May for an afternoon of dialogue.")).toBeVisible();
  await expect(frame.getByText("Unsubscribe")).toBeVisible();

  // The id comes off the save's own response, so the cleanup cannot miss a
  // draft that was created by a save whose navigation then stalled.
  const [saved] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/campaigns") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Save draft", exact: true }).click(),
  ]);
  expect(saved.ok(), `the composer's save endpoint: HTTP ${saved.status()}`).toBeTruthy();
  const { id } = (await saved.json()) as { id: string };
  toClean = id;

  await expect(page).toHaveURL(/\/admin\/emails\/[0-9a-f-]{36}\/edit$/);
  await page.goto("/admin/emails");
  await expect(page.getByRole("heading", { name: /Draft campaigns/ })).toBeVisible();
  await expect(page.getByText(subject)).toBeVisible();

  await page.goto(`/admin/emails/${id}/edit`);
  await expect(page.getByPlaceholder("e.g. June newsletter")).toHaveValue(subject);
  await expect(frame.getByText("Join us in May for an afternoon of dialogue.")).toBeVisible();
});

test("a campaign goes live only after a test and an approval, and Cancel in the countdown puts it back in drafts", async ({ page, baseURL }) => {
  test.setTimeout(45_000);
  await sweep(page, baseURL!);
  const { id, subject } = await arrangeDraft(page, baseURL!);
  toClean = id;
  await page.goto(`/admin/emails/${id}/edit`);
  const send = page.getByRole("button", { name: /Send live email to 1 person/ });
  const approve = page.getByLabel(/I’ve checked the test/);
  await expect(send).toBeDisabled();
  await expect(approve).toBeDisabled();

  // Read the test send's answer, not the control it unlocks: the editor counts
  // a test as sent after any response, the route's rate-limit refusal included.
  const [testSend] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/campaigns/test") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Send a test" }).click(),
  ]);
  expect(testSend.ok(), `POST /api/campaigns/test: HTTP ${testSend.status()}`).toBeTruthy();
  const result = (await testSend.json()) as { ok?: boolean; reason?: string };
  expect(result.ok === true || result.reason === "not_configured", `a test send must go or say sending is off; it answered ${JSON.stringify(result)}`).toBeTruthy();
  await approve.check();
  await expect(send).toBeEnabled();

  await send.click();
  await page.getByRole("button", { name: "Send to 1 person" }).click();

  await expectRingStatus(page, "starting");
  await expect(page.locator("[data-send-status-area] [data-send-summary]")).toHaveText(/^Sending in \d+ s$/);
  await expect(page.getByRole("button", { name: /Send live email/ }), "a second press would be a second send").toHaveCount(0);

  // Pause is absent during the countdown: there is nothing sending to pause.
  await ring(page).click();
  await expect(panel(page).getByText(subject)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Pause" })).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Don't send it" }).click();

  await expect(async () => expect(await statusOf(page, id)).toBe("draft")).toPass({ timeout: 10_000 });
  await expectRingStatus(page, "cancelled");
});

test("a send under way can be paused, resumed, and the rest stopped", async ({ page, baseURL }) => {
  test.setTimeout(45_000);
  await sweep(page, baseURL!);
  const { id } = await arrangeDraft(page, baseURL!);
  toClean = id;
  const started = await page.request.post(`/api/campaigns/${id}/send`, { data: {}, headers: originHeaders(baseURL!) });
  expect(started.ok(), `POST /api/campaigns/${id}/send: HTTP ${started.status()} ${await started.text()}`).toBeTruthy();
  // The ring is on every admin screen, not only in Emails.
  await page.goto("/admin/events");
  await expectRingStatus(page, "starting");

  await ring(page).click();
  await panel(page).getByRole("button", { name: "Send now" }).click();
  await expectRingStatus(page, "sending");
  // SES is dormant, so the one recipient stays queued. Anchored at the start:
  // the rate and time left appear only while a drain is running in the process
  // that answered the poll.
  await expect(panel(page).locator("[data-send-summary]")).toHaveText(/^0 of 1 sent/);

  await panel(page).getByRole("button", { name: "Pause" }).click();
  await expectRingStatus(page, "paused");
  await panel(page).getByRole("button", { name: "Resume" }).click();
  await expectRingStatus(page, "sending");
  await panel(page).getByRole("button", { name: "Pause" }).click();
  await expectRingStatus(page, "paused");

  await panel(page).getByRole("button", { name: "Cancel the rest" }).click();
  await page.getByRole("button", { name: "Stop the remaining 1" }).click();

  await expect(async () => expect(await statusOf(page, id)).toBe("cancelled")).toPass({ timeout: 10_000 });
  await expectRingStatus(page, "cancelled");
  await expect(ring(page)).toHaveAttribute("aria-label", /0 sent, 1 not sent/);
});

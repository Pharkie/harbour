import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { loginAsMember } from "./_auth";
import { fromFreshAddress } from "./_client-address";
import { createFixtureEvent, deleteFixtureEvent, withAdminApi } from "./_event-fixture";
import { mailbox } from "../../src/lib/org";

/**
 * PROPOSE A SESSION (docs/conference-proposals.md): the public form on a
 * conference, as a guest and as a signed-in member. The call closing itself
 * after its last day is pinned in tests/integration/event-proposals.
 *
 * 🛑 BRING YOUR OWN CALL (tests/e2e/CLAUDE.md). A fresh conference with its own
 * questions and closing day is made through the office's routes at the start,
 * and in the `finally` every proposal it received is deleted through the staff
 * route before the event goes — an event people have proposed to cannot be
 * deleted, which is the rule, so the order is the cleanup.
 */

const today = (offsetDays = 0): string => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000));
  const p = (t: string) => parts.find((x) => x.type === t)!.value;
  return `${p("year")}-${p("month")}-${p("day")}`;
};

type Call = { id: string; slug: string; title: string };

async function arrangeCall(api: APIRequestContext, origin: string): Promise<Call> {
  const headers = { origin };
  const event = await createFixtureEvent(api, origin, { title: `E2E propose ${Date.now()}`, category: "conference", published: true, startsInMinutes: 60 * 24 * 40 });
  const made = await api.post(`/api/events/${event.id}/proposal-form`, { headers });
  expect(made.ok(), `arrange: make the call's form: ${made.status()}`).toBeTruthy();
  const { formId } = (await made.json()) as { formId: string };
  for (const q of [
    { kind: "long_text", label: "Programme biography", required: true },
    { kind: "several_choices", label: "How did you hear about the conference?", choices: [{ label: "Society mailing" }, { label: "A colleague" }] },
    { kind: "yes_no", label: "Do you consent to being filmed?", required: true },
    { kind: "file", label: "Supporting paper", fileTypes: ["pdf"], maxFiles: 1 },
  ]) {
    const added = await api.post(`/api/forms/${formId}/questions`, { headers, data: q });
    expect(added.ok(), `arrange: add "${q.label}": ${added.status()} ${await added.text()}`).toBeTruthy();
  }
  await setCloseOn(api, origin, event.id, today(7));
  return event;
}

async function setCloseOn(api: APIRequestContext, origin: string, id: string, closeOn: string | null): Promise<void> {
  const res = await api.patch(`/api/events/${id}/proposal-form`, { headers: { origin }, data: { closeOn } });
  expect(res.ok(), `arrange: set the closing day: ${res.status()} ${await res.text()}`).toBeTruthy();
  expect(((await res.json()) as { closeOn: string | null }).closeOn).toBe(closeOn);
}

async function cleanUp(baseURL: string, call: Call, proposalIds: string[]): Promise<void> {
  await withAdminApi(baseURL, async (api, origin) => {
    for (const id of proposalIds) {
      const gone = await api.delete(`/api/events/${call.id}/proposals/${id}`, { headers: { origin } });
      expect(gone.status(), `cleanup: delete proposal ${id}`).toBe(200);
    }
    await deleteFixtureEvent(api, origin, call.id);
  });
}

/** Fill the session and the organisers' questions, which both kinds of proposer answer. */
async function fillSession(page: Page): Promise<void> {
  const form = page.locator("[data-proposal-form]");
  await form.getByLabel("Session title").fill("The silence between us");
  await form.getByLabel("Summary").fill("Silence, read as a conversation of its own.");
  await form.getByRole("radio", { name: "Workshop" }).check();
  await form.getByLabel("Programme biography").fill("Ruth is an existential psychotherapist in Leeds.");
  await form.getByRole("checkbox", { name: "Society mailing" }).check();
  await form.locator("fieldset", { hasText: "Do you consent to being filmed?" }).getByRole("radio", { name: "Yes" }).check();
  await form.getByLabel(/Supporting paper/).setInputFiles({ name: "paper.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\nA supporting paper.") });
}

/**
 * Send, recording the id the route answers with in `sent` before anything is
 * asserted, so a failure after the proposal exists still cleans it up.
 *
 * 🛑 THROUGH `page.route`, NOT `waitForResponse`. The form navigates the moment
 * the answer arrives, and Chromium drops a response body once its page has
 * gone, so `response.json()` after the fact throws, the id is never recorded,
 * and the cleanup's own failure then hides the real one. Reading the body in
 * the route, before handing it to the page, cannot lose it.
 */
async function send(page: Page, call: Call, sent: string[]): Promise<void> {
  let status = 0;
  let answer = "";
  await page.route(`**/api/events/${call.id}/proposals`, async (route) => {
    const response = await route.fetch();
    status = response.status();
    answer = await response.text();
    const { proposalId } = JSON.parse(answer) as { proposalId?: string };
    if (proposalId) sent.push(proposalId);
    await route.fulfill({ response, body: answer });
  });
  await page.getByRole("button", { name: "Send proposal" }).click();
  await page.waitForURL(new RegExp(`/events/${call.slug}/propose\\?sent=1$`));
  expect(status, `the proposal was refused: ${answer}`).toBe(200);
  await expect(page.locator("[data-proposal-sent]")).toHaveText("Your proposal has been sent. Thank you.");
}

// Every proposal counts against a per-address limit (10 an hour), and every e2e
// server is `::1`: each test sends from an address of its own
// (tests/e2e/_client-address.ts).
test.beforeEach(async ({ page }) => {
  await fromFreshAddress(page);
});

test("a guest chooses to go on as a guest, is told what to fix without losing a word, and sends", async ({ page, baseURL }) => {
  const call = await withAdminApi(baseURL!, arrangeCall);
  const sent: string[] = [];
  try {
    await page.goto(`/events/${call.slug}`);
    const block = page.locator("#call-for-proposals");
    await expect(block).toContainText("Call for proposals");
    await block.getByRole("link", { name: "Propose a session" }).click();

    // The choice step: two equal ways on, and no form until one is taken.
    const choice = page.locator("[data-proposer-choice]");
    await expect(choice.getByRole("link", { name: "Sign in as a member" })).toHaveAttribute("href", `/sign-in?next=${encodeURIComponent(`/events/${call.slug}/propose`)}`);
    await expect(page.locator("[data-proposal-form]")).toHaveCount(0);
    await choice.getByRole("link", { name: "Continue as a guest" }).click();

    const form = page.locator("[data-proposal-form]");
    await form.waitFor({ state: "attached" });
    await expect(page.locator("[data-proposal-form][data-ready]"), "the island has hydrated").toHaveCount(1);
    await form.getByLabel("Session title").fill("The silence between us");
    await page.getByRole("button", { name: "Send proposal" }).click();

    // Checked in the browser: nothing was posted, the first gap has focus, and
    // what was typed is still there.
    await expect(form.getByLabel("Your name")).toBeFocused();
    await expect(form.locator('[data-question="name"]')).toContainText("Answer this question.");
    await expect(form.locator('[data-question="sessionKind"]')).toContainText("Answer this question.");
    await expect(form.getByLabel("Session title")).toHaveValue("The silence between us");

    await form.getByLabel("Your name").fill("Ruth Adlington");
    await form.getByLabel("Your email").fill(`ruth.e2e.${Date.now()}@example.org`);
    await fillSession(page);
    await send(page, call, sent);
  } finally {
    await cleanUp(baseURL!, call, sent);
  }
});

test("a signed-in member skips the choice, is asked for nothing their record holds, and sends", async ({ page, baseURL }) => {
  const call = await withAdminApi(baseURL!, arrangeCall);
  const sent: string[] = [];
  try {
    await loginAsMember(page);
    await page.goto(`/events/${call.slug}/propose`);
    await expect(page.locator("[data-proposer-choice]")).toHaveCount(0);
    const form = page.locator("[data-proposal-form]");
    await expect(page.locator("[data-proposal-form][data-ready]")).toHaveCount(1);
    await expect(form.locator("[data-proposer]")).toContainText(mailbox("student"));
    await expect(form.getByLabel("Your name")).toHaveCount(0);
    await expect(form.getByLabel("Your email")).toHaveCount(0);
    await fillSession(page);
    await send(page, call, sent);
  } finally {
    await cleanUp(baseURL!, call, sent);
  }
});

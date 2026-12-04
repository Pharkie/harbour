import { expect, test, type APIRequestContext } from "@playwright/test";

import { loginAsAdmin, loginAsMember } from "./_auth";
import { createFixtureEvent, deleteFixtureEvent, withAdminApi } from "./_event-fixture";
import { removeGuestContacts } from "./_guest-contacts";
import { mailbox } from "../../src/lib/org";

/**
 * REVIEW PROPOSALS (docs/conference-proposals.md): accept with a message,
 * decline, Add to speakers ending on the public event page, Link a guest whose
 * address is a member's, several decided at once from the keyboard, and a
 * member with no Events role refused by the API itself. Marking spam and a
 * guest speaker's required email are pinned in
 * tests/integration/proposal-review. There is no plain Delete on the screen;
 * the API's DELETE is what cleans up here.
 *
 * 🛑 BRING YOUR OWN CALL (tests/e2e/CLAUDE.md). A fresh conference, its
 * question and three guest proposals are made at the start through the
 * office's routes and the public form's own route; the `finally` deletes every
 * proposal still there, then the event (an event with proposals cannot go, so
 * the order is the cleanup). The speaker added here is a contact, removed with
 * it (`removeGuestContacts`).
 */

type Call = { id: string; slug: string; title: string };

/** Posts from an address of this spec's own, so its proposals never spend the
 *  hourly allowance another spec's proposals come from (the route keys on the
 *  last X-Forwarded-For hop, services/rate-limit.ts). */
const FROM = `10.73.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

/** The office makes the call: a published conference, one question, open a week. */
async function arrangeCall(api: APIRequestContext, origin: string): Promise<{ call: Call; bio: string }> {
  const headers = { origin };
  const call = await createFixtureEvent(api, origin, { title: `E2E review ${Date.now()}`, category: "conference", published: true, startsInMinutes: 60 * 24 * 40 });
  const made = await api.post(`/api/events/${call.id}/proposal-form`, { headers });
  expect(made.ok(), `arrange: make the call's form: ${made.status()}`).toBeTruthy();
  const { formId } = (await made.json()) as { formId: string };
  const added = await api.post(`/api/forms/${formId}/questions`, { headers, data: { kind: "long_text", label: "Programme biography", required: true } });
  expect(added.ok(), `arrange: add a question: ${added.status()}`).toBeTruthy();
  const bio = ((await added.json()) as { form: { questions: { id: string }[] } }).form.questions[0]!.id;
  const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const opened = await api.patch(`/api/events/${call.id}/proposal-form`, { headers, data: { closeOn: day } });
  expect(opened.ok(), `arrange: open the call: ${opened.status()}`).toBeTruthy();
  return { call, bio };
}

/** Three guests propose, through the public form's own route, from a context
 *  with nobody signed in (a signed-in post proposes as that record). */
async function arrange(baseURL: string, guest: APIRequestContext): Promise<{ call: Call; ids: Record<"ruth" | "tom" | "dana", string> }> {
  const { call, bio } = await withAdminApi(baseURL, arrangeCall);
  const origin = new URL(baseURL).origin;
  const send = async (name: string, email: string, title: string) => {
    const res = await guest.post(`/api/events/${call.id}/proposals`, {
      headers: { origin, accept: "application/json", "x-forwarded-for": FROM },
      multipart: { name, email, title, summary: `${title}, in a sentence.`, sessionKind: "talk", [`q_${bio}`]: `${name} is a psychotherapist.` },
    });
    const body = (await res.json()) as { proposalId?: string };
    expect(res.status(), `arrange: propose "${title}": ${JSON.stringify(body)}`).toBe(200);
    return body.proposalId!;
  };
  return {
    call,
    ids: {
      ruth: await send("Ruth Adlington", "ruth.review@example.org", "The silence between us"),
      tom: await send("Tom Whitfield", "tom.review@example.org", "Freedom after Sartre"),
      // The seeded qualified member's address (Dana Whitfield), typed by a guest.
      dana: await send("Dana Whitfield", mailbox("qualified"), "Boredom in the consulting room"),
    },
  };
}

async function cleanUp(baseURL: string, call: Call, ids: string[]): Promise<void> {
  await withAdminApi(baseURL, async (api, origin) => {
    for (const id of ids) {
      const gone = await api.delete(`/api/events/${call.id}/proposals/${id}`, { headers: { origin } });
      expect([200, 404], `cleanup: delete proposal ${id}`).toContain(gone.status());
    }
    await deleteFixtureEvent(api, origin, call.id);
  });
}

test("an Events admin accepts with a message, adds to speakers, declines, links a member's address, and decides two at once", async ({ page, baseURL, playwright }) => {
  // The proposals come from a context with nobody signed in, as a guest's would.
  const guest = await playwright.request.newContext({ baseURL });
  let call: Call | null = null;
  let ids: string[] = [];
  try {
    const arranged = await arrange(baseURL!, guest);
    call = arranged.call;
    ids = Object.values(arranged.ids);
    const { ruth, tom, dana } = arranged.ids;

    await loginAsAdmin(page);
    await page.goto(`/admin/events/${call.id}?tab=proposals`);
    const list = page.locator("[data-proposals-list]");
    await expect(list.locator("[data-proposal-row]")).toHaveCount(3);
    await expect(list.getByRole("button", { name: "Not decided 3" })).toBeVisible();

    // Accept Ruth's, with a note; the dialog returns focus on Esc first.
    await list.locator(`[data-proposal-row="${ruth}"]`).click();
    await expect(page).toHaveURL(new RegExp(`proposal=${ruth}`));
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    await accept.click();
    await expect(page.getByRole("dialog")).toContainText("Emails Ruth Adlington, ruth.review@example.org");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(accept).toBeFocused();
    await accept.click();
    const message = page.getByRole("textbox", { name: "Message" });
    await expect(message).toHaveAttribute("placeholder", "Optional message");
    await message.fill("We have put your talk on the Saturday afternoon.");
    await page.getByRole("button", { name: "Accept and email" }).click();
    const view = page.locator("[data-proposal-view]");
    await expect(view.locator("[data-decision]")).toContainText("We have put your talk on the Saturday afternoon.");
    await expect(view.getByText("Accepted", { exact: true }).first()).toBeVisible();

    // Add to speakers, and the public page names her.
    await view.getByRole("button", { name: "Add to speakers" }).click();
    await expect(view.locator(".tag-good", { hasText: "Speaker" })).toBeVisible();
    await expect(view.getByRole("button", { name: "Add to speakers" })).toHaveCount(0);
    const pub = await page.context().newPage();
    await pub.goto(`/events/${call.slug}`);
    await expect(pub.getByRole("heading", { name: "Speaker", exact: true })).toBeVisible();
    await expect(pub.getByText("Ruth Adlington", { exact: true })).toBeVisible();
    await pub.close();
    // Her email came with her from the proposal, for the Society only: not on
    // the public page, and not in either calendar file.
    for (const path of [`/events/${call.slug}`, "/events.ics", `/api/events/${call.id}/calendar.ics`]) {
      const res = await page.context().request.get(path);
      expect(res.ok(), `${path}: ${res.status()}`).toBeTruthy();
      expect(await res.text(), `${path} carries no speaker email`).not.toContain("ruth.review@example.org");
    }
    const stored = await page.request.get(`/api/events/${call.id}`);
    expect(JSON.stringify(((await stored.json()) as { event: { speakers: unknown[] } }).event.speakers)).toContain("ruth.review@example.org");

    // Decline Tom's.
    await page.goto(`/admin/events/${call.id}?tab=proposals&proposal=${tom}`);
    await view.getByRole("button", { name: "Decline", exact: true }).click();
    await page.getByRole("textbox", { name: "Message" }).fill("We had many more proposals than places.");
    await page.getByRole("button", { name: "Decline and email" }).click();
    await expect(view.locator("[data-decision]")).toContainText("We had many more proposals than places.");
    await expect(view.getByRole("button", { name: "Accept", exact: true }), "a decision can be changed").toBeVisible();
    await expect(view.getByRole("button", { name: "Accept", exact: true }), "focus goes to the button that replaced Decline").toBeFocused();
    await expect(view.getByRole("button", { name: "Delete", exact: true }), "decline is where a proposal ends").toHaveCount(0);

    // Link Dana's to the member whose address it carries.
    await page.goto(`/admin/events/${call.id}?tab=proposals&proposal=${dana}`);
    const match = view.locator("[data-member-match]");
    // It names the MEMBER the address belongs to, and what the button does to
    // the proposal.
    await expect(match).toContainText("Dana Whitfield is a member with this email address.");
    await expect(match.getByRole("link", { name: "Dana Whitfield" })).toHaveAttribute("href", /\/people\//);
    await match.getByRole("button", { name: "Link this proposal to their record", exact: true }).click();
    await expect(match).toHaveCount(0);
    await expect(view.locator("[data-proposer]").getByRole("link", { name: "Dana Whitfield" })).toHaveAttribute("href", /\/people\//);

    // The list says what happened.
    await page.goto(`/admin/events/${call.id}?tab=proposals`);
    await expect(list.getByRole("button", { name: "Accepted 1" })).toBeVisible();
    await expect(list.getByRole("button", { name: "Declined 1" })).toBeVisible();

    // Tick Tom's (declined) and Dana's (not decided) from the keyboard, and
    // accept both at once. A bulk act counts only the ones it changes: both
    // can be accepted, only Dana's declined.
    await list.locator(`[data-proposal-select="${tom}"]`).focus();
    await page.keyboard.press("Space");
    await list.locator(`[data-proposal-select="${dana}"]`).focus();
    await page.keyboard.press("Space");
    await expect(page.getByText("2 selected")).toBeVisible();
    await expect(page.getByRole("button", { name: "Decline 1" })).toBeVisible();
    const acceptTwo = page.getByRole("button", { name: "Accept 2" });
    await acceptTwo.focus();
    await page.keyboard.press("Enter");
    const bulk = page.getByRole("dialog", { name: "Accept 2 proposals" });
    await expect(bulk).toContainText("Freedom after Sartre · Tom Whitfield");
    await expect(bulk).toContainText("Boredom in the consulting room · Dana Whitfield");
    await page.keyboard.press("Escape");
    await expect(bulk).toHaveCount(0);
    await expect(acceptTwo, "Esc hands focus back to the bar").toBeFocused();
    await page.keyboard.press("Enter");
    await bulk.getByRole("textbox", { name: "Message" }).fill("We look forward to seeing you both.");
    await bulk.getByRole("button", { name: "Accept and email" }).click();
    await expect(bulk).toHaveCount(0);
    await expect(list.getByRole("button", { name: "Accepted 3" })).toBeVisible();
    await expect(page.getByText("2 selected"), "the selection goes with the act").toHaveCount(0);
    await expect(list.locator("[data-proposals-select-all]"), "and focus stays in the list").toBeFocused();
    await page.goto(`/admin/events/${call.id}?tab=proposals&proposal=${tom}`);
    await expect(view.locator("[data-decision]")).toContainText("We look forward to seeing you both.");
  } finally {
    await guest.dispose();
    if (call) await cleanUp(baseURL!, call, ids);
    await removeGuestContacts(["ruth.review@example.org"]);
  }
});

test("a member with no Events role cannot read the proposals through the API", async ({ page, baseURL, playwright }) => {
  const guest = await playwright.request.newContext({ baseURL });
  let call: Call | null = null;
  let ids: string[] = [];
  try {
    const arranged = await arrange(baseURL!, guest);
    call = arranged.call;
    ids = Object.values(arranged.ids);
    await loginAsMember(page);
    const origin = new URL(baseURL!).origin;
    const list = await page.request.get(`/api/events/${call.id}/proposals`, { headers: { origin } });
    expect(list.status()).toBe(403);
    const one = await page.request.get(`/api/events/${call.id}/proposals/${arranged.ids.ruth}`, { headers: { origin } });
    expect(one.status()).toBe(403);
    expect(await one.text()).not.toContain("Ruth");
    const csv = await page.request.post(`/api/events/${call.id}/proposals/export`, { headers: { origin }, data: {} });
    expect(csv.status()).toBe(403);
  } finally {
    await guest.dispose();
    if (call) await cleanUp(baseURL!, call, ids);
  }
});

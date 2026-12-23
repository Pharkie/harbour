import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { createFixtureEvent, deleteFixtureEvent } from "./_event-fixture";
import { removeGuestContacts } from "./_guest-contacts";

/**
 * Who speaks at an event: a member picked from People with the same
 * search-and-select the journal uses for an issue's editors, shown on the
 * public event page; and a guest with an email, who is a person too (matched
 * on the address or made a contact), whose name on the record opens them. The
 * matching, the facet and the merge are held against the service in
 * tests/integration/guest-speaker-people.integration.test.ts.
 *
 * 🛑 BRING YOUR OWN EVENT (tests/e2e/CLAUDE.md). The event is made by the test
 * and deleted in a `finally`; nothing seeded is touched, so no run can leave a
 * speaker on a page somebody is about to screenshot. A guest's contact
 * outlives the event, so the `finally` removes it (`removeGuestContacts`).
 *
 * 🛑 AND BRING YOUR OWN MEMBER'S NAME, from the API the picker itself reads:
 * one side of the assertion has to come off the real artefact, and here that
 * artefact is /api/members.
 */

const adminOrigin = (page: Page): string => new URL(page.url()).origin;
test("an event's speakers can be picked from the membership, and show on the event page", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = new URL(page.url()).origin;

  const list = await page.request.get("/api/members");
  expect(list.ok(), `arrange: GET /api/members: ${list.status()}`).toBeTruthy();
  const { members } = (await list.json()) as { members: { id: string; name: string; first: string; last: string; email: string; status?: string | null }[] };
  // A current member whose shown name carries a title, so the pill, the record
  // and the event page are held to the name as it is shown: a page that fell
  // back to the first and last name would drop the title and fail here.
  const person = members.find((m) => m.status === "Active" && m.first.trim() && m.last.trim() && m.name !== `${m.first} ${m.last}`);
  expect(person, "the members list has a current member with a title to pick (TITLED in src/db/seed.ts)").toBeTruthy();
  const name = person!.name;
  // A name is somebody's, so it can hold a regex metacharacter — "Dr." and
  // "O(Connor)" are both plausible in a membership register.
  const named = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

  const event = await createFixtureEvent(page.request, origin, { title: `E2E speakers ${Date.now()}` });

  try {
    await page.goto(`/admin/events/${event.id}`);
    // One Edit per region (§101): the picker is a Details field.
    await page.getByRole("button", { name: "Edit…" }).click();

    const picker = page.getByRole("combobox", { name: "Add a speaker" });
    await expect(picker).toBeVisible();
    await expect(picker).toHaveAttribute("placeholder", "+ Add a speaker");
    await picker.fill(name);
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("option", { name: named }).first().click();

    // The pill is the confirmation that the pick landed. It carries no role:
    // the Speakers box holds speakers, and hosts are the Hosts list.
    await expect(page.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
    await expect(page.getByRole("combobox", { name: `Role for ${name}` })).toHaveCount(0);

    const save = page.getByRole("button", { name: /^Save details/ });
    await save.click();
    // 🛑 SAVE DOES NOT CLOSE THE REGION (admin/EventDetail.tsx) — Cancel does,
    // and it asks first if anything is unsaved. Waiting for the flash is what
    // makes the next click a close rather than a discard prompt.
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).first().click();

    // The record's own read view, not the draft: a link to the member's record,
    // which is the half of the link that lives on the event.
    await expect(page.getByRole("link", { name: named })).toBeVisible();

    // Publish through the API rather than the Status… dialog — what is under
    // test is the speaker link; admin-event-create.spec.ts publishes through it.
    const published = await page.request.patch(`/api/events/${event.id}`, { headers: { origin }, data: { published: true } });
    expect(published.ok(), `arrange: publish the fixture event: ${published.status()}`).toBeTruthy();

    await page.goto(`/events/${event.slug}`);
    await expect(page.getByRole("heading", { name: "Speaker", exact: true })).toBeVisible();
    // Linked or plain depending on whether this member is in the directory —
    // both are correct, and which one is a fact about the member, not about
    // this feature. What must be true is that the page names them.
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  } finally {
    await deleteFixtureEvent(page.request, origin, event.id);
  }
});

// 🛑 A PERSON JUST ADDED CAN BE GIVEN A PHOTO AT ONCE (28 Nov 2026), through
// the site's one crop, and Save applies it; the red bin on their card takes them off.
test("a speaker just added gets a cropped photo before the event is saved, and the bin removes them", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = adminOrigin(page);
  const list = await page.request.get("/api/members");
  expect(list.ok(), `arrange: GET /api/members: ${list.status()}`).toBeTruthy();
  const { members } = (await list.json()) as { members: { id: string; name: string; status?: string | null }[] };
  // Somebody with no speaker photo yet, so the test leaves them as it found them.
  let person: { id: string; name: string } | undefined;
  for (const m of members.filter((x) => x.status === "Active" && x.name.trim()).slice(0, 20)) {
    if ((await page.request.get(`/api/members/${m.id}/speaker-photo`)).status() === 404) {
      person = m;
      break;
    }
  }
  expect(person, "a current member with no speaker photo").toBeTruthy();
  const { id: memberId, name } = person!;
  const named = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const event = await createFixtureEvent(page.request, origin, { title: `E2E speaker photo ${Date.now()}` });
  try {
    await page.goto(`/admin/events/${event.id}`);
    await page.getByRole("button", { name: "Edit…" }).click();
    const picker = page.getByRole("combobox", { name: "Add a speaker" });
    await picker.fill(name);
    await page.getByRole("option", { name: named }).first().click();

    const card = page.locator(`[data-person-card="${memberId}"]`);
    await expect(card.getByRole("radio", { name: "Initials" })).toHaveAttribute("aria-checked", "true");
    const chooser = page.waitForEvent("filechooser");
    await card.getByRole("radio", { name: "Upload a photo" }).click();
    await (await chooser).setFiles(fileURLToPath(new URL("../../public/email-mark.png", import.meta.url)));
    const crop = page.locator("dialog[data-photo-crop]");
    await expect(crop.getByRole("button", { name: "Turn right" })).toBeVisible();
    await crop.getByRole("button", { name: "Turn right" }).click();
    await crop.getByRole("button", { name: "Use this photo" }).click();
    await expect(crop).not.toBeVisible();
    await expect(card.getByRole("radio", { name: "Uploaded photo" })).toHaveAttribute("aria-checked", "true");
    // Nothing is saved yet: the choice waits for Save, like every field here.
    expect((await page.request.get(`/api/members/${memberId}/speaker-photo`)).status()).toBe(404);

    // 🛑 Save held until the photo has landed: a second click in that window must
    // not send the photo again (nor Cancel reopen the editor).
    let photoPosts = 0;
    page.on("request", (rq) => {
      if (rq.method() === "POST" && rq.url().includes(`/api/members/${memberId}/speaker-photo`)) photoPosts++;
    });
    await page.getByRole("button", { name: /^Save details/ }).dblclick();
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    await expect.poll(async () => (await page.request.get(`/api/members/${memberId}/speaker-photo`)).status()).toBe(200);
    expect(photoPosts, "the photo was sent once").toBe(1);
    await expect(card.getByRole("radio", { name: "Uploaded photo" })).toHaveAttribute("aria-checked", "true");
    // Put the person back as found while the event still bills them (the server
    // takes a photo change only for somebody on an event this admin may edit).
    expect((await page.request.delete(`/api/members/${memberId}/speaker-photo`, { headers: { origin } })).ok()).toBeTruthy();

    // The bin on the right of the card takes them off the event.
    await card.getByRole("button", { name: `Remove ${name}` }).click();
    await expect(card).toHaveCount(0);
    await page.getByRole("button", { name: /^Save details/ }).click();
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    const saved = (await (await page.request.get(`/api/events/${event.id}`)).json()) as { event: { people: { memberId: string }[] } };
    expect(saved.event.people.map((p) => p.memberId)).not.toContain(memberId);
  } finally {
    // A run that stopped half-way still leaves the person as found.
    await page.request.delete(`/api/members/${memberId}/speaker-photo`, { headers: { origin } }).catch(() => undefined);
    await deleteFixtureEvent(page.request, origin, event.id);
  }
});

test("a guest speaker with an email opens their own person record", async ({ page }) => {
  await loginAsAdmin(page);
  const unique = Date.now().toString(36);
  const email = `e2e-guest-speaker-${unique}@example.org`;
  const event = await createFixtureEvent(page.request, adminOrigin(page), { title: `E2E guest speaker ${unique}`, startsInMinutes: 60 * 24 * 60 });

  try {
    const patched = await page.request.patch(`/api/events/${event.id}`, {
      headers: { origin: adminOrigin(page) },
      data: { speakers: [{ name: "Ruth Adlington", bio: "", imageId: null, email }] },
    });
    expect(patched.ok(), `arrange: name a guest speaker: ${patched.status()} ${await patched.text()}`).toBeTruthy();

    await page.goto(`/admin/events/${event.id}`);
    const guest = page.getByRole("link", { name: "Ruth Adlington", exact: true });
    await expect(guest).toBeVisible();
    await guest.click();
    await expect(page).toHaveURL(/\/admin\/people\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1 }).first()).toContainText("Ruth Adlington");
  } finally {
    await deleteFixtureEvent(page.request, adminOrigin(page), event.id);
    await removeGuestContacts([email]);
  }
});

// The one search's "Add <name> as a new speaker" (services/event-new-speaker.ts).
test("a new speaker is made a person at once, a held address offers that person, and Cancel adds nobody", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = adminOrigin(page);
  const unique = Date.now().toString(36);
  const email = `e2e-new-speaker-${unique}@example.org`;
  const late = `e2e-late-speaker-${unique}@example.org`;
  const name = `Nadia Okafor ${unique}`;
  const event = await createFixtureEvent(page.request, origin, { title: `E2E new speaker ${unique}` });

  try {
    await page.goto(`/admin/events/${event.id}`);
    await page.getByRole("button", { name: "Edit…" }).click();
    const picker = page.getByRole("combobox", { name: "Add a speaker" });
    const startNew = async (typed: string, address: string) => {
      await picker.fill(typed);
      await page.getByRole("option", { name: `Add ${typed} as a new speaker` }).click();
      const dialog = page.getByRole("dialog", { name: "New speaker" });
      await dialog.getByRole("textbox", { name: "New speaker email" }).fill(address);
      return dialog;
    };

    await (await startNew(name, email)).getByRole("button", { name: "Add speaker" }).click();
    await expect(page.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
    // Before the event is saved, the record is there.
    const found = (await (await page.request.get(`/api/people/lookup?q=${encodeURIComponent(email)}`)).json()) as { total: number };
    expect(found.total).toBe(1);

    await page.getByRole("button", { name: `Remove ${name}` }).click();
    await (await startNew("Someone Else", email)).getByRole("button", { name: "Add speaker" }).click();
    const held = page.getByRole("dialog", { name: "Already in Harbour" });
    await expect(held.getByRole("status")).toHaveText(`Already in Harbour: ${name}`);
    await expect(held.getByRole("button", { name: "Add as speaker" })).toBeFocused();
    await held.getByRole("button", { name: "Add as speaker" }).click();
    await expect(page.getByRole("button", { name: `Remove ${name}` })).toBeVisible();

    // Cancelled while the answer is on its way: nobody is added.
    let release!: () => void;
    const held_back = new Promise<void>((r) => (release = r));
    await page.route("**/api/events/speakers", async (route) => {
      await held_back;
      await route.continue();
    });
    const dialog = await startNew("Too Late", late);
    await dialog.getByRole("button", { name: "Add speaker" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const answered = page.waitForResponse("**/api/events/speakers");
    release();
    await (await answered).finished();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove Too Late" })).toHaveCount(0);
  } finally {
    await deleteFixtureEvent(page.request, origin, event.id);
    await removeGuestContacts([email, late]);
  }
});

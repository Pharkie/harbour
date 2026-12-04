import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { createFixtureEvent, deleteFixtureEvent } from "./_event-fixture";
import { removeGuestContacts } from "./_guest-contacts";

// "Send a note to speakers and hosts", end to end: the identity row draws the
// button only once the programme names somebody it could reach, the dialog
// lists each address once, the send lands in the same log as the attendee
// note, tagged, and the event goes at the end.
//
// 🛑 GUESTS ONLY, BY DESIGN. A MEMBER on the programme would be sent to, and a
// send writes a row on that member's record that deleting the event does not
// remove: a leak into the shared dev database on every run. Member speakers and
// hosts, the erased-member rule and a guest with no email are covered against
// the service in tests/integration/speaker-note.integration.test.ts. A guest
// with an email is a person (a contact, made on save), so the test removes the
// contacts its own addresses made (`removeGuestContacts`).

// Two months out: a normal upcoming event, nowhere near its reminders.
const STARTS_IN_MINUTES = 60 * 24 * 60;

const adminOrigin = (page: Page): string => new URL(page.url()).origin;
const identity = (page: Page) => page.locator("[data-record-identity]");

test("event editor: the note to speakers and hosts reaches each address once and is logged", async ({ page }) => {
  await loginAsAdmin(page);
  const unique = Date.now().toString(36);
  const shared = `e2e-speaker-${unique}@example.org`;
  const own = `e2e-speaker-${unique}-2@example.org`;
  const event = await createFixtureEvent(page.request, adminOrigin(page), {
    title: "E2E speaker note",
    startsInMinutes: STARTS_IN_MINUTES,
  });

  try {
    // Nobody on the programme: no note to speakers and hosts.
    await page.goto(`/admin/events/${event.id}`);
    await expect(identity(page).getByRole("button", { name: "Status…" })).toBeVisible();
    await expect(identity(page).getByRole("button", { name: "Email speakers and hosts…", exact: true })).toHaveCount(0);

    // Three guests, two sharing an address in different cases.
    const patched = await page.request.patch(`/api/events/${event.id}`, {
      headers: { origin: adminOrigin(page) },
      data: {
        speakers: [
          { name: "Ada Nkemelu", bio: "", imageId: null, email: shared },
          { name: "A. Nkemelu", bio: "", imageId: null, email: shared.toUpperCase() },
          { name: "Tomás Ruiz", bio: "", imageId: null, email: own },
        ],
      },
    });
    expect(patched.ok(), `arrange: name three guest speakers: ${patched.status()} ${await patched.text()}`).toBeTruthy();

    // One click crosses to the Emails tab AND opens the dialog, as the
    // attendee note's does.
    await page.reload();
    const opener = identity(page).getByRole("button", { name: "Email speakers and hosts…", exact: true });
    await opener.click();
    await expect(page).toHaveURL(/tab=emails/);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Email speakers and hosts" })).toBeVisible();

    // Each address once: the first guest's, then the second's own.
    const recipients = dialog.getByRole("list", { name: "Recipients" }).locator("[data-recipient]");
    await expect(recipients).toHaveCount(2);
    await expect(recipients.nth(0)).toContainText("Ada Nkemelu");
    await expect(recipients.nth(0)).toContainText(shared);
    await expect(recipients.nth(1)).toContainText("Tomás Ruiz");
    await expect(dialog.getByText("A. Nkemelu")).toHaveCount(0);

    const send = dialog.getByRole("button", { name: "Send to 2 people", exact: true });
    await expect(send).toBeDisabled();
    const subject = `Programme timings ${unique}`;
    await dialog.getByLabel("Message subject").fill(subject);
    await dialog.getByLabel("Message to speakers and hosts").fill("Please arrive by 9:30 for the sound check.");
    // The server's answer first, then the line drawn from it, so a red says
    // which of the two was slow. With email off the send does not start and
    // answers at once; a slow answer here is the server, not the dialog.
    const [answer] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/events/${event.id}/messages/speakers`) && r.request().method() === "POST", { timeout: 5_000 }),
      send.click(),
    ]);
    expect(answer.ok(), `POST the note: HTTP ${answer.status()}`).toBeTruthy();
    // The gate runs with email off, so nothing leaves and the line says so: it
    // reports what went, never the size of the list.
    expect(await answer.json()).toMatchObject({ sent: 0, addressed: 2 });
    await expect(dialog.getByText("Sent to 0 of 2 people.", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Message subject")).toHaveValue("");

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();

    // The log is the attendee note's, and the row says who it went to.
    const row = page.locator("#tabpanel-emails [data-note]").filter({ hasText: subject });
    await expect(row).toHaveAttribute("data-note", "speakers");
    await expect(row.locator("[data-note-audience]")).toHaveText("· Speakers and hosts");
    await expect(row).toContainText("0 recipients");

    // The Emails tab carries its own opener beside the attendee note's.
    await expect(page.locator("#tabpanel-emails").getByRole("button", { name: "Email speakers and hosts…", exact: true })).toBeVisible();
  } finally {
    await deleteFixtureEvent(page.request, adminOrigin(page), event.id);
    await removeGuestContacts([shared, own]);
  }
});

import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "../_auth";

// THE OPTIONAL DONATION AT EVENT CHECKOUT, with payments configured.
//
// 🛑 It lives in this directory because this directory's server runs with a
// fake Stripe key. `playwright.config.ts` passes the key to the payments
// `webServer` only, never to the runner, so a skip keyed on
// `process.env.STRIPE_SECRET_KEY` in a spec would skip on every run.
//
// Nothing here completes a checkout: the key is fake and the panel is
// client-side arithmetic.

/** A published, bookable event. `/events/past` is a listing, not an event, and a
 *  closed or past event has no booking form to donate from. */
async function bookableEvent(page: Page): Promise<{ href: string; id: string }> {
  await page.goto("/events");
  const hrefs = (
    await page.locator('a[href^="/events/"]').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).getAttribute("href") ?? ""))
  ).filter((h) => h !== "/events/past" && h !== "/events");
  const events = (await (await page.request.get("/api/events")).json()).events as { id: string; slug: string }[];
  for (const href of hrefs) {
    await page.goto(href);
    if ((await page.getByRole("button", { name: /Book|Register/ }).count()) > 0) {
      const id = events.find((e) => e.slug === href.split("/").pop())?.id;
      if (id) return { href, id };
    }
  }
  throw new Error("no bookable event in this dataset");
}

async function setDonations(page: Page, id: string, on: boolean, baseURL: string) {
  const r = await page.request.patch(`/api/events/${id}`, { data: { donationsEnabled: on }, headers: { origin: baseURL } });
  expect(r.ok(), "the donations toggle should save").toBeTruthy();
}

/** The event's current setting, so this spec can put back what it found rather
 *  than its own idea of the default. */
async function donationsOf(page: Page, id: string): Promise<boolean> {
  const { event } = (await (await page.request.get(`/api/events/${id}`)).json()) as { event: { donationsEnabled: boolean } };
  return event.donationsEnabled;
}

test("with donations invited and payments live, the gift is added to the total", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  // 🛑 ARRANGED HERE, NOT INHERITED. The local gate runs e2e unsharded and in
  // order, so a spec cannot rely on a sibling having found and toggled an event
  // before it. It finds its own and turns the invitation on itself.
  const { href, id } = await bookableEvent(page);
  const wasInviting = await donationsOf(page, id);
  await setDonations(page, id, true, baseURL ?? "");

  try {
    await page.goto(href);
    // 🛑 A LADDER OF BUTTONS, NOT AN AMOUNT BOX. `getByLabel(/Add a donation/)`
    // matches the group's own aria-label, not an input.
    const cells = page.getByRole("group", { name: /Add a donation/i }).getByRole("button");
    await expect(cells.first()).toHaveText("None");
    const book = page.getByRole("button", { name: /Book|Register/ });
    const before = (await book.textContent()) ?? "";

    // A named cell moves the total. Retried until the island answers: the SSR
    // buttons are clickable before hydration and a pre-hydration click lands on
    // dead HTML — the same race booking-donation.spec.ts documents.
    const five = cells.filter({ hasText: /^£5$/ });
    await expect(async () => {
      await five.click();
      await expect(five).toHaveAttribute("aria-pressed", "true", { timeout: 1000 });
    }).toPass();
    await expect(page.getByText("Total")).toBeVisible();
    await expect(book, "the total moved").not.toHaveText(before);

    // Out of bounds is refused IN THE FORM, before anyone reaches Stripe. The
    // amount field only exists behind "Other".
    await cells.filter({ hasText: /^Other$/ }).click();
    const amount = page.getByLabel("Donation amount in pounds");
    await expect(amount).toBeVisible();
    await amount.fill("0.50");
    await expect(page.getByText(/A donation can be between/)).toBeVisible();
    await expect(book).toBeDisabled();

    // Back to None and the booking is exactly what it was.
    await cells.first().click();
    await expect(book).toBeEnabled();
    await expect(book).toHaveText(before);
  } finally {
    await setDonations(page, id, wasInviting, baseURL ?? "");
  }
});

test("an event that does NOT invite one shows no field, even with payments live", async ({ page, baseURL }) => {
  // The event's own switch closes the field: a key does not open it behind the
  // office's back.
  await loginAsAdmin(page);
  const { href, id } = await bookableEvent(page);
  const before = await donationsOf(page, id);
  await setDonations(page, id, false, baseURL ?? "");

  try {
    await page.goto(href);
    await expect(page.getByLabel(/Add a donation/i)).toHaveCount(0);
  } finally {
    await setDonations(page, id, before, baseURL ?? "");
  }
});

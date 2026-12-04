import { expect, test } from "@playwright/test";
import { DEFAULT_EVENT_TICKET_TIERS } from "../../src/lib/event-tiers";
import { loginAsAdmin } from "./_auth";
import { deleteFixtureEvent } from "./_event-fixture";

// Add an event is one page, top to bottom: details and ticket types, one
// Create, born a draft. Publish is then the record's own act.
//
// 🛑 BRING YOUR OWN EVENT (tests/e2e/CLAUDE.md). The event is made by the test
// and deleted in a `finally`, and the delete is ASSERTED: a draft left behind
// lands in the events list somebody screenshots.

const idFromRecordUrl = (url: string) => url.match(/\/admin\/events\/([0-9a-f-]{36})/)?.[1] ?? "";

test("one Create makes the whole event, details and tickets, as a draft, and Publish puts it on the site", async ({ page }) => {
  await loginAsAdmin(page);
  let id = "";
  try {
    await page.goto("/admin/events/new");
    await expect(page.getByLabel("Title", { exact: true })).toBeVisible();

    await page.getByLabel("Title", { exact: true }).fill("E2E one-page creation");
    await page.getByLabel("Starts", { exact: true }).fill("2030-03-04T18:30");
    await page.getByLabel("Ends", { exact: true }).fill("2030-03-04T20:00");
    await page.getByLabel("Capacity").fill("40");

    // 🛑 THE TABLE IS NOT EMPTY. A new event opens with the Society's default
    // tiers, so this adds one to them and addresses the LAST row.
    const seeded = DEFAULT_EVENT_TICKET_TIERS.length;
    await page.getByRole("button", { name: /Add ticket type/i }).click();
    await page.getByRole("textbox", { name: "Ticket type label" }).last().fill("E2E extra tier");
    // A type added here starts priced: its £ box is open, Free unticked.
    await expect(page.getByRole("checkbox", { name: "Free", exact: true }).last()).not.toBeChecked();
    // 🛑 LEFT WITHOUT A PRICE IT IS REFUSED, NOT CREATED FREE: the mark lands
    // on its own £ box and the page stays put.
    const extraPrice = page.getByRole("textbox", { name: "Price in pounds" }).last();
    await page.getByRole("button", { name: /Create draft event/i }).click();
    await expect(extraPrice).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("alert").filter({ hasText: "Enter a price, or tick Free." })).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/events\/new$/);
    await extraPrice.fill("12.50");
    await expect(extraPrice).not.toHaveAttribute("aria-invalid", "true");

    await page.getByRole("button", { name: /Create draft event/i }).click();

    // It lands on the RECORD, which owns the event from here.
    await expect(page).toHaveURL(/\/admin\/events\/[0-9a-f-]{36}$/);
    id = idFromRecordUrl(page.url());
    expect(id, "created event id from the record URL").not.toBe("");

    // Born a DRAFT. The CHIP: "Draft" is also the Public page row in the glance panel.
    await expect(page.locator(".tag").getByText("Draft", { exact: true })).toBeVisible();

    // Everything from BOTH sections of the one page landed, in one request.
    const ev = (await (await page.request.get(`/api/events/${id}`)).json()).event as {
      title: string;
      slug: string;
      capacity: number | null;
      published: boolean;
      tiers: { label: string; pricePennies: number }[];
    };
    expect(ev.title).toBe("E2E one-page creation");
    expect(ev.capacity).toBe(40);
    expect(ev.published).toBe(false);
    // The seeded rows came through untouched alongside the one that was typed.
    expect(ev.tiers).toHaveLength(seeded + 1);
    expect(ev.tiers.find((t) => t.label === "E2E extra tier")?.pricePennies).toBe(1250);
    expect((await page.request.get(`/events/${ev.slug}`)).status(), "a draft is not on the site").toBe(404);

    // Nobody can book a draft and its public page is that 404, so the record
    // offers neither the attendee note nor the link.
    const identity = page.locator("[data-record-identity]");
    await expect(identity.getByRole("button", { name: "Status…" })).toBeVisible();
    await expect(identity.getByRole("button", { name: "Email all attendees…", exact: true })).toHaveCount(0);
    await expect(identity.getByRole("link", { name: "View public page ↗" })).toHaveCount(0);

    // Publish, from the Status… menu beside the chip it changes.
    await page.getByRole("button", { name: "Status…" }).click();
    await page.getByRole("menuitem", { name: /Publish/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.locator(".tag").getByText("Published", { exact: true })).toBeVisible();
    await expect(identity.getByRole("button", { name: "Email all attendees…", exact: true })).toBeVisible();
    await expect(identity.getByRole("link", { name: "View public page ↗" })).toHaveAttribute("href", `/events/${ev.slug}`);

    await page.goto(`/events/${ev.slug}`);
    await expect(page.getByRole("heading", { level: 1, name: "E2E one-page creation" })).toBeVisible();
  } finally {
    if (id) await deleteFixtureEvent(page.request, new URL(page.url()).origin, id);
  }
});

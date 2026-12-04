import { expect, test } from "@playwright/test";

import { loginAsMember } from "./_auth.js";

// A sign-up writes nothing until its emailed link is opened
// (services/mailing-list.ts), so nothing here needs cleaning up. The link
// itself is covered in tests/integration/mailing-list.integration.test.ts.
//
// The form is rate-limited per connection in the `rate_limits` table, which
// outlives a run, so each run signs up from its own documentation-range
// address (2001:db8::/32).
const runIp = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}::1`;

// The refusal goes first: an accepted sign-up replaces the form with its thank
// you, and a refusal leaves the form standing.
test("a visitor can sign up from the homepage, and a bad address comes back with a message", async ({ page }) => {
  test.setTimeout(2 * 25_000);
  await page.setExtraHTTPHeaders({ "x-forwarded-for": runIp });
  await page.goto("/");
  const box = page.locator("#mailing-list");
  await box.scrollIntoViewIfNeeded();

  await test.step("a bad address comes back to the same page with a message", async () => {
    await box.getByPlaceholder("First name").fill("Bad");
    await box.getByPlaceholder("Last name").fill("Address");
    // A shape type=email lets through and the server refuses.
    await box.getByPlaceholder("Email address").fill("nope@nodot");
    await box.getByRole("button", { name: "Subscribe" }).click();
    await page.waitForURL(/subscribe=invalid_email/);
    await expect(page.locator("#mailing-list")).toContainText(/doesn’t look right/i);
  });

  await test.step("an accepted sign-up asks them to confirm from their email", async () => {
    const retry = page.locator("#mailing-list");
    await retry.scrollIntoViewIfNeeded();
    await retry.getByPlaceholder("First name").fill("Homepage");
    await retry.getByPlaceholder("Last name").fill("Visitor");
    await retry.getByPlaceholder("Email address").fill(`e2e-${Date.now()}@example.org`);
    await retry.getByRole("button", { name: "Subscribe" }).click();
    await page.waitForURL(/subscribed=1/);
    await expect(page.locator("#mailing-list")).toContainText(/check your email for a link to confirm/i);
  });
});

test("signing up twice says the same thing, the return path stays on the site, and the link works signed out", async ({ baseURL, request }) => {
  const origin = new URL(baseURL!).origin;
  const post = (form: Record<string, string>) =>
    request.post("/api/subscribe", { form, headers: { origin, "x-forwarded-for": runIp }, maxRedirects: 0 });

  await test.step("signing up twice says exactly the same thing", async () => {
    // Otherwise the form tells anyone whether an address is on the list.
    const form = { next: "/", first_name: "Dup", last_name: "Licate", email: `dup-${Date.now()}@example.org` };
    const first = await post(form);
    const second = await post(form);
    expect(first.headers()["location"]).toBe(second.headers()["location"]);
    expect(first.headers()["location"]).toContain("subscribed=1");
  });

  await test.step("the return path cannot be used to bounce someone off-site", async () => {
    const res = await post({ next: "https://evil.example.com/", first_name: "A", last_name: "B", email: `x-${Date.now()}@example.org` });
    const loc = res.headers()["location"] ?? "";
    expect(loc.startsWith(origin)).toBe(true);
    expect(loc).not.toContain("evil.example.com");
  });

  await test.step("the link's button is open to somebody signed out", async () => {
    const res = await request.post("/api/subscribe/confirm", { form: { token: "not-a-real-link" }, headers: { origin }, maxRedirects: 0 });
    expect(res.headers()["location"] ?? "").toContain("/subscribe/not-a-real-link?done=0");
  });
});

// The band asks a signed-in member for nothing the Society holds: it posts no
// fields, and the server takes their name and address from their own record.
// Signed out, the same empty post has no address to send to.
test("a signed-in member subscribes with one button, from their own record", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const headers = { origin, "x-forwarded-for": runIp };

  const anon = await request.post("/api/subscribe", { form: { next: "/" }, headers, maxRedirects: 0 });
  expect(anon.headers()["location"] ?? "", "an empty sign-up from nobody should be refused for its address").toContain("subscribe=invalid_email");

  await loginAsMember(page);
  const own = await page.request.post("/api/subscribe", { form: { next: "/" }, headers, maxRedirects: 0 });
  expect(own.headers()["location"] ?? "", "a member's one-button sign-up should go through on their own details").toContain("subscribed=1");
});

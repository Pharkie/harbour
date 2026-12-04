import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth.js";

// The section offline switches, through the real middleware, which no unit or
// integration test reaches: a percent-encoded path must not slip past, and the
// answer is a temporary 503, never a 410.

test("an offline section refuses its front door, its side doors and encoded paths — and staff still pass", async ({ page, browser }) => {
  await loginAsAdmin(page);
  const origin = new URL(page.url()).origin;
  const put = (offline: string[]) => page.request.put("/api/website/sections", { data: { offline }, headers: { origin } });

  expect((await put(["directory", "events"])).ok()).toBe(true);
  const anon = await browser.newContext();
  try {
    // Front door: 503 (temporary — never 410, which invites deindexation),
    // with Retry-After so a crawler knows to come back.
    const front = await anon.request.get("/find-a-therapist");
    expect(front.status()).toBe(503);
    expect(front.headers()["retry-after"]).toBeTruthy();

    // A percent-encoded path decodes to the same route and must match too.
    expect((await anon.request.get("/%66ind-a-therapist")).status()).toBe(503);

    // The old spelling 302s into the section, so it ends refused too.
    expect((await anon.request.get("/directory")).status()).toBe(503);

    // Side doors: the calendar feed and the section's API refuse as well.
    expect((await anon.request.get("/events.ics")).status()).toBe(503);
    expect((await anon.request.get("/api/directory/anyone/click")).status()).toBe(503);

    // A section that is NOT offline serves normally.
    expect((await anon.request.get("/journal")).status()).toBe(200);

    // Staff see the real section — somebody has to look at the thing they
    // took down to decide it is fixed.
    expect((await page.request.get("/find-a-therapist")).status()).toBe(200);
  } finally {
    expect((await put([])).ok()).toBe(true);
    await anon.close();
  }

  // Back on: the front door serves again, so the restore is proven too.
  expect((await page.request.get("/find-a-therapist")).status()).toBe(200);
});

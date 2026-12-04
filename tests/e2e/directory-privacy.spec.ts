import { expect, test } from "@playwright/test";

import { freshClientAddress } from "./_client-address.js";

// Find a therapist sends only what it shows, and a bulk copy of the profiles is
// slow (services/directory-rate.ts).

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

test("the list page carries no member's bio and no member id outside a photo address", async ({ request }) => {
  const res = await request.get("/find-a-therapist", { headers: { "x-forwarded-for": freshClientAddress() } });
  expect(res.ok()).toBe(true);
  const html = await res.text();
  expect(html).toContain("data-row");
  // Every seeded listing's bio reads "<name> is an existential psychotherapist
  // working in <place>." (src/db/seed.ts).
  expect(html.toLowerCase()).not.toContain("is an existential psychotherapist working in");
  // The photo address is the one place an id may still appear.
  expect(html.replace(/\/api\/members\/[0-9a-f-]{36}\/photo/gi, "")).not.toMatch(UUID);
});

test("a visitor gets 20 profile pages an hour, and a 429 on the 21st", async ({ request }) => {
  const address = freshClientAddress();
  const headers = { "x-forwarded-for": address };
  const list = await (await request.get("/find-a-therapist", { headers: { "x-forwarded-for": freshClientAddress() } })).text();
  const slug = list.match(/href="\/find-a-therapist\/(?!online")([a-z0-9-]+)"/)?.[1];
  expect(slug).toBeTruthy();

  for (let i = 0; i < 20; i++) {
    expect((await request.get(`/find-a-therapist/${slug}`, { headers })).status()).toBe(200);
  }
  expect((await request.get(`/find-a-therapist/${slug}`, { headers })).status()).toBe(429);
  // The list itself is never limited.
  expect((await request.get("/find-a-therapist", { headers })).status()).toBe(200);
});

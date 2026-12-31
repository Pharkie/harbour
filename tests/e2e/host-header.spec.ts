import { expect, test } from "@playwright/test";

import { ORG_PUBLIC_HOSTS } from "../../src/lib/org.js";

// What the built server makes of a request's Host, sent as Caddy sends it: TLS
// ended at the proxy, so plain HTTP with the forwarded scheme and host.
const asCaddy = (host: string) => ({ host, "x-forwarded-proto": "https", "x-forwarded-host": host });

test("a listed host over forwarded https gets https addresses of its own", async ({ request }) => {
  const host = ORG_PUBLIC_HOSTS[0]!;
  const res = await request.get("/sitemap.xml", { headers: asCaddy(host) });
  expect(res.status()).toBe(200);
  expect(await res.text()).toContain(`<loc>https://${host}/`);
});

test("an unlisted host is refused", async ({ request }) => {
  const res = await request.get("/sitemap.xml", { headers: asCaddy("evil.example") });
  expect(res.status()).toBe(421);
});

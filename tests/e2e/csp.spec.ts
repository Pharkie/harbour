import { createHash } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// The Content-Security-Policy hardens script-src (hashed, no inline) without
// breaking hydration or styling. A blocked script or style logs a "Content
// Security Policy" / "Refused to …" console error, so the risky surfaces are
// loaded and none may fire.
//
// Astro computes script hashes at build time, so `script-src` exists only on the
// production build, which the gate serves (HARBOUR_E2E_PROD_BUILD). A bare run
// against `bun run dev` skips the two tests that read it.

function trackCspViolations(page: Page): string[] {
  const hits: string[] = [];
  page.on("console", (m) => {
    const t = m.text();
    if (/content security policy|refused to (load|execute|apply|run)/i.test(t)) hits.push(t);
  });
  page.on("pageerror", (e) => {
    if (/content security policy/i.test(String(e))) hits.push(String(e));
  });
  return hits;
}

const directive = (csp: string, name: string) =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith(name)) ?? "";

test("the response CSP carries a strict, hashed script-src (no inline scripts)", async ({ page }) => {
  test.skip(!process.env.HARBOUR_E2E_PROD_BUILD, "script-src hashes are emitted by the production build; run `bun run verify`");
  const res = await page.goto("/find-a-therapist");
  const csp = res?.headers()["content-security-policy"] ?? "";
  const scriptSrc = directive(csp, "script-src");
  expect(scriptSrc).toContain("'self'");
  expect(scriptSrc).toContain("sha256-");
  expect(scriptSrc).not.toContain("unsafe-inline");
  expect(scriptSrc).not.toContain("unsafe-eval");
  expect(csp).toMatch(/frame-ancestors 'self'/);
  expect(csp).toMatch(/object-src 'none'/);
});

test("form-action names Stripe's hosted pages, or every paid flow is blocked in the browser", async ({ page }) => {
  // Every paid flow is a form POST answered with a 303 to Stripe, and Chrome
  // applies form-action to the whole redirect chain. With 'self' alone the
  // browser cancels the navigation after Harbour has created the Checkout
  // Session. The e2e Stripe stub is same-origin, so nothing else here would
  // notice. Set for every response, dev and production alike.
  const res = await page.goto("/join");
  const formAction = directive(res?.headers()["content-security-policy"] ?? "", "form-action");
  expect(formAction, "the directive is set at all").toContain("'self'");
  expect(formAction, "hosted Checkout: joining, renewing, adding a card, booking, donating, buying an article").toContain("https://checkout.stripe.com");
  expect(formAction, "the Billing Portal: 'Update payment method'").toContain("https://billing.stripe.com");
});

test("public pages with islands and inline scripts or styles raise no CSP violations", async ({ page }) => {
  const hits = trackCspViolations(page);
  await page.goto("/");
  await page.goto("/sign-in");
  await page.goto("/find-a-therapist");
  await page.goto("/find-a-therapist?view=map");
  await expect(page.locator(".leaflet-container").first(), "the map island hydrated").toBeVisible();
  await page.goto("/journal");
  expect(hits).toEqual([]);
});

test("the signed-in account page and the admin app hydrate under CSP with no violations", async ({ page }) => {
  const hits = trackCspViolations(page);
  await loginAsAdmin(page);
  await page.goto("/account");
  await expect(page.getByText(/Good (morning|afternoon|evening)/)).toBeVisible();
  await page.goto("/admin");
  await expect(page.getByRole("searchbox", { name: "Filter people", exact: true }), "the admin app hydrated").toBeVisible();
  expect(hits).toEqual([]);
});

// An on* attribute is refused in production (there is no script-src-attr), but
// only when its event fires, so the violation tracker above never sees it. It is
// checked as a property of the rendered DOM instead, which also fails on the dev
// server.

/** Every on* attribute in the document, as "<tag attr=value>" for the message. */
async function inlineHandlers(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes)
        .filter((a) => /^on[a-z]+$/i.test(a.name))
        .map((a) => `<${el.tagName.toLowerCase()} ${a.name}="${a.value.slice(0, 60)}">`),
    ),
  );
}

const PUBLIC_PAGES = ["/", "/sign-in", "/find-a-therapist", "/journal", "/events", "/membership", "/contact", "/about"];
const SIGNED_IN_PAGES = ["/account", "/account/details", "/account/profile", "/admin"];

test("no page renders an inline event handler, signed out or in", async ({ page }) => {
  const check = async (path: string) => {
    await page.goto(path);
    if (path === "/admin") await expect(page.getByRole("searchbox", { name: "Filter people", exact: true })).toBeVisible();
    expect(
      await inlineHandlers(page),
      `${path} renders an inline event handler. It does nothing in production: move the listener into a hoisted <script>, which Astro bundles and hashes.`,
    ).toEqual([]);
  };
  for (const path of PUBLIC_PAGES) await check(path);
  await loginAsAdmin(page);
  for (const path of SIGNED_IN_PAGES) await check(path);
});

// An inline script whose body varies with the row being rendered (a
// `define:vars` value, say) has a hash the build never saw, so production
// refuses it while dev runs it. One page of each collection, from the sitemap.

/** Bodies of the inline scripts a browser would execute. JSON data blocks are
 *  never executed, so script-src does not apply to them. */
async function inlineScriptBodies(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("script:not([src])"))
      .filter((s) => !/^application\/(ld\+)?json$/i.test((s.getAttribute("type") ?? "").trim()))
      .map((s) => s.textContent ?? "")
      .filter((body) => !body.includes("__astro_dev_toolbar__")),
  );
}

test("every inline script on a page is allowlisted by the CSP", async ({ page }) => {
  test.skip(!process.env.HARBOUR_E2E_PROD_BUILD, "script-src is emitted by the production build; run `bun run verify`");
  const res = await page.request.get("/sitemap.xml");
  expect(res.status(), "/sitemap.xml should return 200").toBe(200);
  const paths = [...(await res.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
  const collections: Array<[string, (p: string) => boolean]> = [
    ["a directory profile", (p) => /^\/find-a-therapist\/./.test(p)],
    ["a journal article", (p) => /^\/journal\/./.test(p) && !p.startsWith("/journal/issues")],
    ["a journal issue", (p) => /^\/journal\/issues\/./.test(p)],
    ["an event", (p) => /^\/events\/./.test(p) && p !== "/events/past"],
  ];
  for (const [label, match] of collections) {
    const path = paths.find(match);
    expect(path, `the seed has no ${label} for this check to load`).toBeTruthy();
    const served = await page.goto(path!);
    const csp = served?.headers()["content-security-policy"] ?? "";
    for (const body of await inlineScriptBodies(page)) {
      const hash = createHash("sha256").update(body, "utf8").digest("base64");
      expect(csp, `${path} renders an inline script whose hash sha256-${hash} is not in script-src`).toContain(`sha256-${hash}`);
    }
  }
});

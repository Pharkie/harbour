import { describe, expect, it, vi } from "vitest";

import { renderCampaign } from "../../src/services/email-templates.js";

/**
 * THE "VIEW IN BROWSER" PAGE RUNS NO SCRIPT, WHATEVER A CAMPAIGN'S LINKS SAY.
 *
 * The page is served on Harbour's own origin from an API route, which gets no
 * script rule from Astro. A button block's address is typed by staff and is
 * not checked for its scheme, so `javascript:` reaches the page as a link; the
 * response's own policy is what stops it running for every member who clicks.
 * The campaign service is stubbed with the real renderer: what is under test is
 * the route's headers.
 */

const hostile = renderCampaign({
  subject: "Autumn programme",
  blocks: [
    { type: "text", text: "Our autumn seminars are open for booking." },
    { type: "button", label: "Book now", url: "javascript:fetch('/api/account/details',{method:'POST'})" },
  ],
  footerLinks: {},
});
vi.mock("../../src/services/campaigns.js", () => ({
  renderCampaignForView: async (id: string) => (id === "00000000-0000-0000-0000-00000000c0de" ? { subject: "Autumn programme", html: hostile.html } : null),
}));

const route = await import("../../src/pages/emails/view/[id].js");
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
const get = (id: string) => route.GET({ params: { id } } as any) as Promise<Response>;

describe("the campaign view route", () => {
  it("serves the campaign under a policy that allows no script", async () => {
    const res = await get("00000000-0000-0000-0000-00000000c0de");
    expect(res.status).toBe(200);
    // The hostile link is still in the page; the policy is what makes it inert.
    expect(await res.text()).toContain('href="javascript:');
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/script-src/);
    expect(csp).toMatch(/(^|;\s*)sandbox( |;|$)/);
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("allow-forms");
  });

  it("is still a 404 for a campaign it does not know", async () => {
    expect((await get("00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });
});

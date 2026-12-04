import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The welcome email's green "This is a preview" box goes out only before
// launch (the committee beta on a test key), and never once the live key is in.
const launch = vi.hoisted(() => ({ before: true }));
vi.mock("../../src/services/stripe-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/stripe-client.js")>()),
  isBeforeLaunch: () => launch.before,
}));

describe.skipIf(!hasDb)("welcome email preview box (integration)", () => {
  let svc: typeof import("../../src/services/system-emails.js");
  const send = () => svc.resolveSystemEmail("member-welcome", { vars: { first_name: "Jane", article_count: "1,423", issue_count: "69", welcome_address: "example.org/welcome" }, ctaUrl: "https://x/welcome/abc" });

  beforeAll(async () => {
    await resetDb();
    svc = await import("../../src/services/system-emails.js");
  });
  afterAll(async () => resetDb());

  it("carries the preview box, above the anti-phishing box, before launch", async () => {
    launch.before = true;
    const { email } = await send();
    expect(email.text).toContain("This is a preview, before we launch");
    expect(email.html).toContain("This is a preview, before we launch");
    expect(email.html.indexOf("This is a preview")).toBeLessThan(email.html.indexOf("How to tell this email is really from us"));
    // The blue box says who it goes to, truly: a few members, not every member.
    expect(email.text).toContain("We are sending it to a few members");
    expect(email.text).not.toContain("We are sending it to every member");
  });

  it("leaves it out after launch", async () => {
    launch.before = false;
    const { email } = await send();
    expect(email.text).not.toContain("This is a preview");
    expect(email.html).not.toContain("This is a preview");
    expect(email.html).toContain("How to tell this email is really from us");
    expect(email.text).toContain("We are sending it to every member, about our new site.");
    expect(email.text).not.toContain("a few members");
  });
});

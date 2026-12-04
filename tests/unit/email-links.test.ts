import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { markCredentialLinksUntracked } from "../../src/lib/email-links";
import { actionEmail } from "../../src/services/email-templates";

const BASE = "https://www.example.org";

describe("credential links are not click-tracked", () => {
  it.each(["/welcome/abc123", "/reset-password/abc123", "/verify-email/abc123", "/confirm-email/abc123"])(
    "the button on %s carries ses:no-track",
    (path) => {
      const { html } = actionEmail({ heading: "H", message: "M", ctaLabel: "Go", ctaUrl: `${BASE}${path}` });
      const out = markCredentialLinksUntracked(html);
      expect(out).toMatch(new RegExp(`<a [^>]*href="${BASE}${path}"[^>]* ses:no-track[ >]`));
    },
  );

  it("leaves an ordinary link, and the unsubscribe link, tracked", () => {
    const html = `<a href="${BASE}/events/spring">Event</a> <a href="${BASE}/unsubscribe?m=1&amp;t=x">Stop</a> <a href="${BASE}/welcome">Welcome page</a>`;
    expect(markCredentialLinksUntracked(html)).not.toContain("ses:no-track");
  });

  it("is applied to the HTML part inside sendSes", () => {
    expect(readFileSync("src/services/ses.ts", "utf8")).toContain("Html: { Data: markCredentialLinksUntracked(out.html) }");
  });
});

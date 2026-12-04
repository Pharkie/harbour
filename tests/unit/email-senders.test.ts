import { describe, expect, it } from "vitest";

import { ORG_DOMAIN, ORG_NAME, mailbox } from "../../src/lib/org.js";
import { EMAIL_SENDERS, isAllowedSender, senderHeader } from "../../src/lib/email-senders.js";

describe("email senders", () => {
  it("only allows addresses on the list", () => {
    expect(isAllowedSender(mailbox("events"))).toBe(true);
    expect(isAllowedSender("attacker@evil.example")).toBe(false);
    expect(isAllowedSender("")).toBe(false);
  });

  it("every allowed sender is on the Society's domain", () => {
    for (const s of EMAIL_SENDERS) expect(s.address.endsWith(`@${ORG_DOMAIN}`)).toBe(true);
  });

  it("formats a display From header", () => {
    expect(senderHeader(mailbox("chair"))).toBe(`${ORG_NAME} <${mailbox("chair")}>`);
  });
});

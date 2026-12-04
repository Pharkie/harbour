import { describe, expect, it } from "vitest";

import { emailPreferencesPath, emailPreferencesToken, marketingFooterLinks, unsubscribePath, unsubscribeToken, verifyEmailPreferences, verifyUnsubscribe } from "../../src/services/unsubscribe.js";

// The HMAC binds the member id AND (optionally) the category, so a token minted
// for one scope can't be replayed for another.
describe("unsubscribe tokens", () => {
  const m = "11111111-1111-1111-1111-111111111111";

  it("verifies a master token and a category token on their own scope", () => {
    expect(verifyUnsubscribe(m, unsubscribeToken(m))).toBe(true);
    expect(verifyUnsubscribe(m, unsubscribeToken(m, "newsletter"), "newsletter")).toBe(true);
  });

  it("does not accept a master token for a category (or vice versa)", () => {
    expect(verifyUnsubscribe(m, unsubscribeToken(m), "newsletter")).toBe(false);
    expect(verifyUnsubscribe(m, unsubscribeToken(m, "newsletter"))).toBe(false);
  });

  it("does not accept one category's token for another", () => {
    expect(verifyUnsubscribe(m, unsubscribeToken(m, "newsletter"), "announcements")).toBe(false);
  });

  it("rejects a token for a different member", () => {
    const other = "22222222-2222-2222-2222-222222222222";
    expect(verifyUnsubscribe(other, unsubscribeToken(m))).toBe(false);
  });

  it("builds scoped vs all-marketing paths", () => {
    expect(unsubscribePath(m)).toBe(`/unsubscribe?m=${m}&t=${unsubscribeToken(m)}`);
    expect(unsubscribePath(m, "event-reminders")).toBe(`/unsubscribe?m=${m}&c=event-reminders&t=${unsubscribeToken(m, "event-reminders")}`);
  });

  it("has a distinct preferences token that can't be replayed as an unsubscribe token", () => {
    expect(verifyEmailPreferences(m, emailPreferencesToken(m))).toBe(true);
    // The prefs token is NOT a valid all-marketing unsubscribe token (different purpose).
    expect(verifyUnsubscribe(m, emailPreferencesToken(m))).toBe(false);
    expect(verifyEmailPreferences(m, unsubscribeToken(m))).toBe(false);
    expect(emailPreferencesPath(m)).toBe(`/email-preferences?m=${m}&t=${emailPreferencesToken(m)}`);
  });

  it("footer links are category-scoped unsubscribe + a preferences link", () => {
    const links = marketingFooterLinks(m, "event-reminders");
    expect(links.unsubscribe?.url).toContain(`/unsubscribe?m=${m}&c=event-reminders`);
    // The label is the category's own, as the member's switch names it. The KEY
    // is still `event-reminders`: it is on every member_email_prefs row and in
    // every unsubscribe link already sent.
    expect(links.unsubscribe?.label).toBe("Events");
    expect(links.preferencesUrl).toContain(`/email-preferences?m=${m}`);
  });

  // An opt-out from direct messages never stops one (`subscribedToCategory`),
  // so a link offering it would end on a page confirming something untrue.
  it("offers no unsubscribe from direct messages, only the preferences link", () => {
    const links = marketingFooterLinks(m, "ad-hoc");
    expect(links.unsubscribe).toBeUndefined();
    expect(links.preferencesUrl).toContain(`/email-preferences?m=${m}`);
  });
});

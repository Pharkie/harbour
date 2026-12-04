import { describe, expect, it } from "vitest";

import { EMAIL_CATEGORIES, followedSubscription, isEmailCategory, MEMBER_EMAIL_CATEGORIES, optInKey } from "../../src/lib/email-prefs";

const none = new Set<string>();

describe("Noticeboard follows Newsletter", () => {
  it("no choice: subscribed exactly when Newsletter is", () => {
    expect(followedSubscription("noticeboard", none, true)).toBe(true);
    expect(followedSubscription("noticeboard", none, false)).toBe(false);
  });

  it("an explicit opt-out wins whatever Newsletter says", () => {
    const out = new Set(["noticeboard"]);
    expect(followedSubscription("noticeboard", out, true)).toBe(false);
    expect(followedSubscription("noticeboard", out, false)).toBe(false);
  });

  it("an explicit opt-in wins whatever Newsletter says", () => {
    const on = new Set([optInKey("noticeboard")]);
    expect(followedSubscription("noticeboard", on, true)).toBe(true);
    expect(followedSubscription("noticeboard", on, false)).toBe(true);
  });

  it("the opt-in marker is not a category a link or form can name", () => {
    expect(isEmailCategory(optInKey("noticeboard"))).toBe(false);
    expect(isEmailCategory("noticeboard")).toBe(true);
  });

  it("is listed straight after Newsletter, for members and staff alike", () => {
    for (const list of [EMAIL_CATEGORIES, MEMBER_EMAIL_CATEGORIES]) {
      const keys = list.map((c) => c.key);
      expect(keys.indexOf("noticeboard")).toBe(keys.indexOf("newsletter") + 1);
    }
  });
});

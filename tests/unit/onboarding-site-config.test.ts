import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/site/config.js", () => import("../../src/site/config.example.js"));

describe("website and onboarding defaults", () => {
  it("works with an installation that supplies no welcome copy, archive dates, geographic claims or film", async () => {
    const org = await import("../../src/lib/org.js");
    expect(org.ORG_MEMBER_REGION).toBeNull();
    expect(org.JOURNAL_ARCHIVE_START_YEAR).toBeNull();
    expect(org.ONBOARDING_WELCOME_INTRO).toBeNull();
    expect(org.ONBOARDING_WEBSITE).toEqual({
      heading: "The website",
      description: "Find information about the Society and its activities.",
    });
    expect(org.ONBOARDING_FILM).toBeNull();
  });
});

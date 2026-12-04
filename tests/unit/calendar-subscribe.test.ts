import { describe, expect, it } from "vitest";

import { feedUrl, googleSubscribeUrl, outlookSubscribeUrl, subscribeLinks, webcalUrl } from "../../src/lib/calendar-subscribe.js";

// These pin the URL SHAPES. They cannot tell us the vendors still honour them —
// only adding the calendar on a real Google/Apple/Outlook account can, and until
// someone has done that the feature is untested against the real thing.

const ORIGIN = "https://www.example.org";
const PATH = "/events.ics";

describe("feedUrl", () => {
  it("makes the feed absolute — a relative URL is useless to a calendar server", () => {
    expect(feedUrl(ORIGIN, PATH)).toBe("https://www.example.org/events.ics");
  });

  it("doesn't double the slash when the origin carries one", () => {
    expect(feedUrl("https://example.org/", "/events.ics")).toBe("https://example.org/events.ics");
  });
});

describe("webcalUrl", () => {
  it("swaps the scheme and nothing else", () => {
    expect(webcalUrl(ORIGIN, PATH)).toBe("webcal://www.example.org/events.ics");
  });

  it("works from an http origin too (local dev)", () => {
    expect(webcalUrl("http://localhost:4321", PATH)).toBe("webcal://localhost:4321/events.ics");
  });
});

describe("googleSubscribeUrl", () => {
  it("passes the webcal form as cid, encoded", () => {
    expect(googleSubscribeUrl(ORIGIN, PATH)).toBe(
      "https://calendar.google.com/calendar/r?cid=webcal%3A%2F%2Fwww.example.org%2Fevents.ics",
    );
  });

  it("encodes the whole URL, so the scheme colon can't end the parameter early", () => {
    const cid = new URL(googleSubscribeUrl(ORIGIN, PATH)).searchParams.get("cid");
    expect(cid).toBe(webcalUrl(ORIGIN, PATH));
  });
});

describe("outlookSubscribeUrl", () => {
  it("uses the personal host by default and the https feed", () => {
    const url = new URL(outlookSubscribeUrl(ORIGIN, PATH, "Society events"));
    expect(url.host).toBe("outlook.live.com");
    expect(url.pathname).toBe("/calendar/0/addfromweb");
    expect(url.searchParams.get("url")).toBe(feedUrl(ORIGIN, PATH));
    expect(url.searchParams.get("name")).toBe("Society events");
  });

  it("uses the work host when asked — a personal link silently fails for a work account", () => {
    expect(new URL(outlookSubscribeUrl(ORIGIN, PATH, "Society events", { work: true })).host).toBe("outlook.office.com");
  });

  it("sends https, not webcal — Outlook fetches the URL server-side", () => {
    expect(new URL(outlookSubscribeUrl(ORIGIN, PATH, "Society events")).searchParams.get("url")).toMatch(/^https:/);
  });
});

describe("subscribeLinks", () => {
  it("offers every destination, each with a real absolute href", () => {
    const links = subscribeLinks(ORIGIN, PATH, "Society events");
    expect(links.map((l) => l.label)).toEqual(["Google Calendar", "Apple Calendar", "Outlook", "Outlook (work or school)"]);
    for (const l of links) expect(l.href).toMatch(/^(https|webcal):\/\//);
  });

  it("never emits a relative or localhost-less href from a real origin", () => {
    for (const l of subscribeLinks(ORIGIN, PATH, "Society events")) {
      expect(l.href).toContain("www.example.org");
    }
  });
});

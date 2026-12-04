import { describe, expect, it } from "vitest";

import { invalidWebsites, normaliseWebsites, tidyLocation, tidyName, titleCaseName, websiteList, websiteProblems } from "../../src/lib/membertext.js";

describe("titleCaseName", () => {
  it("title-cases ALL-CAPS and all-lower names", () => {
    expect(titleCaseName("GIANFRANCO")).toBe("Gianfranco");
    expect(titleCaseName("buffardi")).toBe("Buffardi");
    expect(titleCaseName("ANNE-MARIE")).toBe("Anne-Marie");
    expect(titleCaseName("O'BRIEN")).toBe("O'Brien");
    expect(titleCaseName("BÉATRICE")).toBe("Béatrice");
  });
  it("leaves deliberately mixed-case names alone", () => {
    expect(titleCaseName("McDonald")).toBe("McDonald");
    expect(titleCaseName("van der Berg")).toBe("van der Berg");
    expect(titleCaseName("de Souza")).toBe("de Souza");
  });
});

describe("tidyName", () => {
  it("fixes prefix-spacing slips on top of casing", () => {
    expect(tidyName("O Connor")).toBe("O'Connor");
    expect(tidyName("O CONNOR")).toBe("O'Connor");
    expect(tidyName("Mc Donald")).toBe("McDonald");
    expect(tidyName("Mac Leod")).toBe("MacLeod");
    expect(tidyName("Niamh O Brien")).toBe("Niamh O'Brien");
    expect(tidyName("Theodore")).toBe("Theodore"); // no false "O " match mid-word
  });
});

describe("tidyLocation", () => {
  it("title-cases the city but keeps a country code uppercase", () => {
    expect(tidyLocation("AVERSA, IT")).toBe("Aversa, IT");
    expect(tidyLocation("london, uk")).toBe("London, UK");
    expect(tidyLocation("NEW YORK, USA")).toBe("New York, USA");
    expect(tidyLocation("Brighton, England")).toBe("Brighton, England");
  });
  it("lowers join-words, fixes single-token cities + postcodes, leaves bare 2-letter codes", () => {
    expect(tidyLocation("Henley On Thames, UK")).toBe("Henley on Thames, UK");
    expect(tidyLocation("Henley-On-Thames, UK")).toBe("Henley-on-Thames, UK");
    expect(tidyLocation("Southend On Sea, UK")).toBe("Southend on Sea, UK");
    expect(tidyLocation("KEW")).toBe("Kew"); // single 3-letter city, not a code
    expect(tidyLocation("N11 2ck, UK")).toBe("N11 2CK, UK"); // postcode
    expect(tidyLocation("CA")).toBe("CA"); // ambiguous bare code — leave
  });
});

describe("normaliseWebsites", () => {
  it("splits a jammed multi-site field, decodes %20, and https-es each (max 3)", () => {
    expect(normaliseWebsites("www.esempio.it;%20www.scuolaesempio.example.it")).toBe("https://www.esempio.it\nhttps://www.scuolaesempio.example.it");
    expect(normaliseWebsites("https://a.com")).toBe("https://a.com");
    expect(normaliseWebsites("a.com, b.com, c.com, d.com")).toBe("https://a.com\nhttps://b.com\nhttps://c.com");
    expect(normaliseWebsites("  ")).toBeNull();
  });
  it("round-trips through websiteList", () => {
    expect(websiteList(normaliseWebsites("a.com\nb.com") ?? "")).toEqual(["https://a.com", "https://b.com"]);
  });
});

describe("websiteProblems — what a member may not store in the Website field", () => {
  const problem = (raw: string) => websiteProblems(raw).map((p) => p.problem);

  it("still catches the typo, which is what it was written for", () => {
    expect(problem("wwwexample")).toEqual(["malformed"]);
    expect(problem("example,com")).toEqual(["malformed", "malformed"]); // the comma splits it
    expect(problem("harbour-db")).toEqual(["malformed"]); // no dot at all
    expect(problem("http://foo.c")).toEqual(["malformed"]); // one-letter last label
    // A trailing dot and a bare IPv6 literal are refused here, before the
    // address policy is consulted — which is why `localhost.` and `[::7f00:1]`
    // do not appear in the next case. The fetcher refuses them too, on a
    // redirect nobody typed (tests/unit/link-check.test.ts).
    expect(problem("http://localhost./")).toEqual(["malformed"]);
    expect(problem("http://[::7f00:1]/")).toEqual(["malformed"]);
  });

  it("🛑 refuses an address inside the box, so it is never saved and FETCHED", () => {
    // Each of these is well-formed, has a dotted host and a last label of two
    // or more characters, so a shape check alone would save it, and the monthly
    // job would then fetch it from inside the box, on the private Docker
    // network, and put the outcome on the member's own profile: a status oracle
    // any member could operate, a month at a time.
    expect(problem("169.254.169.254/latest/meta-data/")).toEqual(["not_public"]); // cloud metadata
    expect(problem("http://metadata.google.internal/")).toEqual(["not_public"]);
    expect(problem("http://127.0.0.10:4321/admin")).toEqual(["not_public"]); // a dev server
    expect(problem("http://192.168.1.10:5432/")).toEqual(["not_public"]);
    expect(problem("http://harbour-pipeline.internal/")).toEqual(["not_public"]);
  });

  it("refuses a port the checker would decline every month anyway", () => {
    // Storing an address we have already decided never to fetch would show
    // "not answering" for ever, with nothing on the screen to explain it.
    expect(problem("https://example.org:8443/")).toEqual(["not_public"]);
  });

  it("leaves an ordinary therapist's website alone", () => {
    for (const raw of ["example.org", "https://www.example.co.uk/x", "http://sub.domain.example.org:80/a?b=c", "https://93.184.216.34/"]) {
      expect(websiteProblems(raw), raw).toEqual([]);
    }
    // Two, jammed into the field the way members type them.
    expect(websiteProblems("www.esempio.it;%20www.scuolaesempio.example.it")).toEqual([]);
  });

  it("names the entry that is wrong, not the whole field", () => {
    expect(websiteProblems("good.example.org http://169.254.169.254/")).toEqual([{ url: "http://169.254.169.254/", problem: "not_public" }]);
    // invalidWebsites is the same answer with the reason dropped.
    expect(invalidWebsites("good.example.org http://169.254.169.254/")).toEqual(["http://169.254.169.254/"]);
  });
});

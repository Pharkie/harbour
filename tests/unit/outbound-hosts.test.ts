import { describe, expect, it } from "vitest";

import { outboundHosts, outboundHostsFact } from "../../src/lib/outbound-hosts.js";

// What a publish hold tells its owner a draft reaches beyond Harbour.
describe("outbound hosts", () => {
  it("names the sites linked to and the sites pictures come from, not Harbour's own", () => {
    const html = '<p><a href="https://bit.ly/x">x</a> <img src="https://tracker.example/p.gif"> see https://evil.example/pay and <a href="https://harbour.test/join">join</a></p>';
    expect(outboundHosts(html, "https://harbour.test")).toEqual({ links: ["bit.ly", "evil.example"], pictures: ["tracker.example"] });
    expect(outboundHostsFact(html, "https://harbour.test")).toBe("Links to bit.ly and evil.example. Pictures from tracker.example");
  });

  it("reads an address as a browser does, however it is spelt", () => {
    for (const href of ["http:evil.example/pay", "https:\\\\evil.example", "https:/\\evil.example", "https&colon;//evil.example", " //evil.example/x"]) {
      expect(outboundHosts(`<a href="${href}">pay</a>`, "https://harbour.test").links, href).toEqual(["evil.example"]);
      expect(outboundHosts(`<img src='${href}'>`, "https://harbour.test").pictures, href).toEqual(["evil.example"]);
    }
    expect(outboundHosts('<span data-href=https:\\\\evil.example>x</span>', "https://harbour.test").links).toEqual(["evil.example"]);
    // Harbour's own, a relative address and an email are no other site.
    expect(outboundHosts('<a href="/join">j</a><a href="mailto:a@b.example">m</a><a href="HTTPS://Harbour.test/x">h</a>', "https://harbour.test")).toEqual({ links: [], pictures: [] });
  });

  it("names a bare address the parser refuses, cut where a linker stops", () => {
    for (const text of ["https://sea-renewals.example[1]", "https://sea-renewals.example|x", "https://sea-renewals.example^", "https://sea-renewals.example%5B", "https://sea-renewals.example{x}", "https://sea-renewals.example`x`"]) {
      expect(outboundHosts(`<p>Renew at ${text} now.</p>`, "https://harbour.test").links, text).toEqual(["sea-renewals.example"]);
    }
    expect(outboundHosts("Renew at http://203.0.113.9[1] now.", "https://harbour.test").links).toEqual(["203.0.113.9"]);
  });

  it("says nothing of a draft that reaches no other site", () => {
    expect(outboundHostsFact('<p>Plain words, <a href="/about">about</a>.</p>', "https://harbour.test")).toBeNull();
  });
});

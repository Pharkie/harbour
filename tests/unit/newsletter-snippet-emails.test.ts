import { describe, expect, it } from "vitest";

import { stripEmailAddresses } from "../../src/services/newsletter-archive.js";

// A newsletter snippet may quote a committee contact page, so the
// address is blanked in the SNIPPET while the page stays findable by the
// person's name (the index is untouched).
describe("stripEmailAddresses", () => {
  it("blanks a plain address and keeps the words around it", () => {
    expect(stripEmailAddresses("Contact <b>Okafor</b> at amara.okafor@example.net for minutes")).toBe(
      "Contact <b>Okafor</b> at [email address] for minutes",
    );
  });
  it("blanks an address the highlighter has marked", () => {
    expect(stripEmailAddresses("write to <b>jane</b>@example.org today")).toBe("write to [email address] today");
  });
  it("leaves text with no address alone", () => {
    const s = "The <b>webmaster</b> reports 400 visits";
    expect(stripEmailAddresses(s)).toBe(s);
  });
});

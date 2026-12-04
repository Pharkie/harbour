import { describe, expect, it } from "vitest";

import { editableEmailDef, fillDetails, fillTemplate } from "../../src/lib/system-email-templates.js";
import { detailsEmail } from "../../src/services/email-templates.js";

/**
 * THE PROPOSAL RECEIPT (docs/conference-proposals.md, PR 2): a copy of every
 * answer, stacked under the prose, and in the member-match variant the one
 * button that can add the proposal to a membership.
 */
describe("a form's answers in an email", () => {
  const answers = [
    { label: "Summary", value: "Silence, read as a conversation." },
    { label: "Programme biography", value: "Line one.\nLine two <script>alert(1)</script>" },
  ];

  it("lists every answer, label then value, escaped, after the button", () => {
    const { html } = detailsEmail({ heading: "Thank you", message: "We've received it.", details: [{ label: "Event", value: "Conference" }], detailsFirst: true, answers, ctaLabel: "Add it", ctaUrl: "https://example.org/claim" });
    const at = (s: string) => html.indexOf(s);
    expect(at("We&#39;ve received it.") >= 0 || at("We've received it.") >= 0).toBe(true);
    expect(at("Add it")).toBeGreaterThan(at("received it"));
    expect(at("Summary")).toBeGreaterThan(at("Add it"));
    expect(at("Programme biography")).toBeGreaterThan(at("Summary"));
    expect(html).toContain("Line one.<br/>Line two &lt;script&gt;");
    expect(html).not.toContain("<script>alert");
  });

  it("puts each answer's label on its own line in the text version", () => {
    const { text } = detailsEmail({ heading: "Thank you", message: "We've received it.", details: [], answers });
    expect(text).toContain("\n\nSummary\nSilence, read as a conversation.\n\nProgramme biography\nLine one.\nLine two");
  });
});

describe("the two receipts in the catalogue", () => {
  it("share their facts panel and differ only in the button", () => {
    const plain = editableEmailDef("proposal-received")!;
    const claim = editableEmailDef("proposal-received-claim")!;
    expect(plain.kind).toBe("notice");
    expect(claim.kind).toBe("action");
    expect(claim.defaults.ctaLabel).toBeTruthy();
    expect(fillDetails(claim.details, claim.sample)).toEqual(fillDetails(plain.details, plain.sample));
    expect(fillTemplate(plain.defaults.subject, plain.sample)).toBe(fillTemplate(claim.defaults.subject, claim.sample));
  });

  it("carries sample answers, so the preview shows the list the send fills", () => {
    for (const key of ["proposal-received", "proposal-received-claim"] as const) {
      expect(editableEmailDef(key)!.sampleAnswers?.length, key).toBeGreaterThan(0);
    }
  });
});

describe("the receipt for a guest from an address that is nobody's", () => {
  // 🛑 The form is public and the address is typed, so a receipt carrying any of
  // the guest's own words is the Society mailing those words to anybody.
  it("names the event and nothing the guest typed", () => {
    const guest = editableEmailDef("proposal-received-guest")!;
    expect(guest.kind).toBe("notice");
    expect(guest.category).toBe("events");
    expect(guest.placeholders.map((p) => p.token)).toEqual(["event_title"]);
    expect(guest.sampleAnswers).toBeUndefined();
    expect(guest.details).toBeUndefined();
    expect(guest.defaults.ctaLabel).toBeUndefined();
    const all = Object.values(guest.defaults).join("\n");
    expect(all).not.toMatch(/\{(?!event_title\})\w+\}/);
    expect(fillTemplate(guest.defaults.subject, guest.sample)).toBe(fillTemplate(editableEmailDef("proposal-received")!.defaults.subject, { event_title: guest.sample.event_title! }));
  });
});

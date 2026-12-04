import { describe, expect, it } from "vitest";

import { ORG_NAME } from "../../src/lib/org.js";
import { actionEmail, detailsEmail, escapeHtml, inlineText, noticeEmail, parseBlocks, relayEmail, renderCampaign, withCref } from "../../src/services/email-templates.js";

describe("escapeHtml", () => {
  it("escapes the dangerous characters", () => {
    expect(escapeHtml(`<script>"&'`)).toBe("&lt;script&gt;&quot;&amp;&#39;");
  });
});

describe("inlineText (constrained markdown links)", () => {
  it("escapes raw HTML — no bold/tag injection", () => {
    expect(inlineText("<b>hi</b> & <script>x</script>")).toBe("&lt;b&gt;hi&lt;/b&gt; &amp; &lt;script&gt;x&lt;/script&gt;");
  });

  it("turns [text](https://…) and [text](mailto:…) into styled links", () => {
    expect(inlineText("see the [guidelines](https://x.org/a)")).toContain('<a href="https://x.org/a"');
    expect(inlineText("see the [guidelines](https://x.org/a)")).toContain(">guidelines</a>");
    expect(inlineText("email [us](mailto:a@example.org)")).toContain('<a href="mailto:a@example.org"');
  });

  it("does NOT linkify javascript: or other schemes", () => {
    const out = inlineText("[evil](javascript:alert(1))");
    expect(out).not.toContain("<a ");
    expect(out).toContain("[evil]");
  });

  it("converts newlines to <br/>", () => {
    expect(inlineText("a\nb")).toBe("a<br/>b");
  });

  it("escapes the link label (no markup through the brackets)", () => {
    expect(inlineText("[<i>x</i>](https://x.org)")).toContain(">&lt;i&gt;x&lt;/i&gt;</a>");
  });
});

describe("withCref (campaign conversion ref on links)", () => {
  it("appends ?cref to a bare http(s) URL and &cref when a query already exists", () => {
    expect(withCref("https://x.org/event", "abc")).toBe("https://x.org/event?cref=abc");
    expect(withCref("https://x.org/event?ref=1", "abc")).toBe("https://x.org/event?ref=1&cref=abc");
  });
  it("preserves a #hash, placing cref before it", () => {
    expect(withCref("https://x.org/p?a=1#book", "abc")).toBe("https://x.org/p?a=1&cref=abc#book");
  });
  it("leaves mailto/tel and cref-less calls untouched", () => {
    expect(withCref("mailto:a@example.org", "abc")).toBe("mailto:a@example.org");
    expect(withCref("https://x.org", undefined)).toBe("https://x.org");
  });
  it("url-encodes the cref", () => {
    expect(withCref("https://x.org", "a b/c")).toBe("https://x.org?cref=a%20b%2Fc");
  });
});

// A campaign's button, image and image link are typed by staff. Only a scheme an
// inbox may follow is kept; anything else is stored as "" (no button, no link).
describe("parseBlocks: the addresses a campaign keeps", () => {
  const blocks = parseBlocks([
    { type: "button", label: "Book now", url: "javascript:fetch('/api/account/details',{method:'POST'})" },
    { type: "button", label: "Write to us", url: "mailto:office@example.org" },
    { type: "button", label: "Read", url: "https://example.org/events/x" },
    { type: "image", url: "javascript:alert(1)", href: "data:text/html,<script>alert(1)</script>", alt: "Hall" },
    { type: "image", url: "https://example.org/campaign-images/a.jpg", href: "JAVASCRIPT:alert(1)" },
    { type: "imageText", url: "mailto:x@example.org", text: "Caption" },
  ]);

  it("drops a javascript: or data: address and keeps http(s) and mailto", () => {
    expect(blocks.map((b) => ("url" in b ? b.url : null))).toEqual(["", "mailto:office@example.org", "https://example.org/events/x", "", "https://example.org/campaign-images/a.jpg", ""]);
    expect(blocks.map((b) => (b.type === "image" ? (b.href ?? null) : "-"))).toEqual(["-", "-", "-", null, null, "-"]);
  });

  it("draws no button and no link for an address it dropped", () => {
    const html = renderCampaign({ subject: "Autumn", blocks, footerLinks: {} }).html;
    expect(html).not.toMatch(/javascript:|data:text/i);
    expect(html).not.toContain(">Book now<");
    expect(html).toContain("mailto:office@example.org");
  });
});

describe("renderCampaign cref decoration", () => {
  const blocks = [
    { type: "button" as const, label: "Book", url: "https://harbour.test/events/x" },
    { type: "text" as const, text: "See [details](https://harbour.test/info)." },
  ];
  it("decorates content links with cref but never the unsubscribe/view-in-browser chrome", () => {
    const { html } = renderCampaign({ subject: "Hi", blocks, cref: "CID", footerLinks: { unsubscribe: { url: "https://harbour.test/u/1", label: "newsletter" }, preferencesUrl: "https://harbour.test/email-preferences?m=1" }, viewUrl: "https://harbour.test/emails/view/CID" });
    expect(html).toContain("https://harbour.test/events/x?cref=CID"); // button
    expect(html).toContain("https://harbour.test/info?cref=CID"); // inline link
    expect(html).toContain('href="https://harbour.test/u/1"'); // unsubscribe — untouched
    expect(html).not.toContain("u/1?cref");
    expect(html).toContain('href="https://harbour.test/emails/view/CID"'); // view-in-browser — untouched
  });
  it("omits cref entirely when not provided (preview/test render)", () => {
    const { html } = renderCampaign({ subject: "Hi", blocks });
    expect(html).not.toContain("cref=");
  });
});

describe("noticeEmail", () => {
  const email = noticeEmail({ heading: "Welcome aboard", message: "First line.\n\nSecond paragraph." });

  it("renders the heading and a branded shell in the HTML", () => {
    expect(email.html).toContain("Welcome aboard");
    // The masthead mark (site/sea/public/email-mark.png), named for a reader who sees
    // no images. Asserted on the <img> itself: the bare short name would also be
    // found in the service footer's account line.
    expect(email.html).toMatch(new RegExp(`<img src="[^"]*/email-mark\\.png" alt="${ORG_NAME}"`));
    expect(email.html).toContain(ORG_NAME);
  });

  it("says why a service email has no unsubscribe link, naming no account (a guest has none)", () => {
    for (const out of [email.html, email.text]) {
      expect(out).toContain("This is a service email, so it has no unsubscribe link.");
      expect(out).not.toMatch(/account/i);
    }
  });

  it("splits blank-line-separated text into paragraphs", () => {
    expect(email.html).toContain("First line.");
    expect(email.html).toContain("Second paragraph.");
    expect((email.html.match(/<p /g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("provides a plain-text fallback with the heading and message", () => {
    expect(email.text).toContain("Welcome aboard");
    expect(email.text).toContain("First line.");
    expect(email.text).toContain(ORG_NAME);
  });

  it("escapes HTML in the message (no injection)", () => {
    const evil = noticeEmail({ heading: "Hi", message: "<script>alert(1)</script>" });
    expect(evil.html).not.toContain("<script>alert(1)</script>");
    expect(evil.html).toContain("&lt;script&gt;");
  });

  it("draws a block of '- ' lines as a list, and keeps the hyphens in the text part", () => {
    const listed = noticeEmail({ heading: "Hi", message: "It gives you:\n\n- Member rates.\n- The <Journal>.\n\nAfter." });
    expect(listed.html).toMatch(/<ul[^>]*><li[^>]*>Member rates\.<\/li><li[^>]*>The &lt;Journal&gt;\.<\/li><\/ul>/);
    expect(listed.html).not.toContain("- Member rates");
    expect(listed.text).toContain("- Member rates.\n- The <Journal>.");
  });

  it("leaves a paragraph that only mentions a hyphen as a paragraph", () => {
    const mixed = noticeEmail({ heading: "Hi", message: "Two things:\n- one" });
    expect(mixed.html).not.toContain("<ul");
    expect(mixed.html).toContain("Two things:<br/>- one");
  });
});

describe("actionEmail", () => {
  const email = actionEmail({ heading: "Confirm", message: "Please confirm.", ctaLabel: "Confirm now", ctaUrl: "https://harbour.test/confirm/abc" });

  it("includes the CTA button with an escaped href", () => {
    expect(email.html).toContain("https://harbour.test/confirm/abc");
    expect(email.html).toContain("Confirm now");
  });

  it("puts the link in the text fallback", () => {
    expect(email.text).toContain("Confirm now: https://harbour.test/confirm/abc");
  });

  it("escapes a hostile CTA url", () => {
    const e = actionEmail({ heading: "x", message: "y", ctaLabel: "z", ctaUrl: 'https://a/"><script>' });
    expect(e.html).not.toContain('"><script>');
  });
});

describe("detailsEmail", () => {
  const email = detailsEmail({
    heading: "Booking confirmed",
    message: "You're booked.",
    details: [
      { label: "Event", value: "Postmodern Playfulness" },
      { label: "Amount", value: "£30.00" },
    ],
  });

  it("renders each detail row in the HTML and text", () => {
    expect(email.html).toContain("Event");
    expect(email.html).toContain("Postmodern Playfulness");
    expect(email.html).toContain("£30.00");
    expect(email.text).toContain("Event: Postmodern Playfulness");
    expect(email.text).toContain("Amount: £30.00");
  });
});

describe("relayEmail (somebody's own words, passed on)", () => {
  const evil = relayEmail({
    heading: "An enquiry from Find a therapist",
    facts: [{ label: "From", value: '<a href="https://phish.example">Jane</a>' }, { label: "Email", value: "jane@example.org" }],
    message: "Hello <img src=x onerror=alert(1)>\n\nA second paragraph.",
    note: "Reply to this email to answer them. We don’t handle bookings.",
  });

  it("escapes everything the sender typed, in the facts and the message", () => {
    expect(evil.html).not.toContain('<a href="https://phish.example">');
    expect(evil.html).not.toContain("<img src=x");
    expect(evil.html).toContain("&lt;a href=&quot;https://phish.example&quot;&gt;Jane&lt;/a&gt;");
    expect(evil.html).toContain("Hello &lt;img src=x onerror=alert(1)&gt;");
  });

  it("frames it: the heading, who wrote, their message, then how to answer", () => {
    const at = (t: string): number => evil.html.indexOf(t);
    expect(at("An enquiry from Find a therapist")).toBeGreaterThan(0);
    expect(at("jane@<wbr>example.org")).toBeGreaterThan(at("An enquiry from Find a therapist"));
    expect(at("Message")).toBeGreaterThan(at("jane@<wbr>example.org"));
    expect(at("We don’t handle bookings.")).toBeGreaterThan(at("A second paragraph."));
    expect(evil.html).toContain("This is a service email, so it has no unsubscribe link.");
  });

  it("keeps the plain-text part readable, the message whole", () => {
    expect(evil.text).toContain("From: <a href=\"https://phish.example\">Jane</a>");
    expect(evil.text).toContain("Email: jane@example.org");
    expect(evil.text).toContain("Message\nHello <img src=x onerror=alert(1)>\n\nA second paragraph.");
    expect(evil.text).toContain("Reply to this email to answer them. We don’t handle bookings.");
  });
});

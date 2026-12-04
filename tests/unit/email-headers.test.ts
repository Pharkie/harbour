import { describe, expect, it } from "vitest";

import { headerText, mailboxHeader } from "../../src/lib/email-headers.js";

// Text bound for an email header (lib/email-headers.ts): one line, and a
// display name SES reads as one mailbox.

describe("headerText", () => {
  it("turns every control character into a space, so a header stays one line", () => {
    expect(headerText("Website enquiry from Ada\r\nBcc: everyone@example.org")).toBe("Website enquiry from Ada Bcc: everyone@example.org");
    expect(headerText("Ada\rOkafor\nand\tco\u0000")).toBe("Ada Okafor and co");
    expect(headerText("  Your renewal  ")).toBe("Your renewal");
  });
});

describe("mailboxHeader", () => {
  it("leaves a plain name bare", () => {
    expect(mailboxHeader("Example Society", "noreply@example.org")).toBe("Example Society <noreply@example.org>");
  });

  it("quotes a name with a comma, so it is one mailbox and not two", () => {
    expect(mailboxHeader("ES, the office", "info@example.org")).toBe('"ES, the office" <info@example.org>');
  });

  it("escapes a quote or backslash inside the quoted name", () => {
    expect(mailboxHeader('The "Society" \\ ES', "info@example.org")).toBe('"The \\"Society\\" \\\\ ES" <info@example.org>');
  });

  it("cannot be made to start a second header", () => {
    const header = mailboxHeader("ES\r\nBcc: x@evil.example", "info@example.org");
    expect(header).toBe('"ES Bcc: x@evil.example" <info@example.org>');
    expect(header).not.toMatch(/[\r\n]/);
  });

  it("is the bare address when the name is empty", () => {
    expect(mailboxHeader("  ", "info@example.org")).toBe("info@example.org");
  });
});

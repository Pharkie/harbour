import { describe, expect, it } from "vitest";

import { contentDisposition } from "../../src/lib/content-disposition.js";

/** The real name, read back out of `filename*` the way a browser does. */
const extName = (header: string): string | null => {
  const m = /filename\*=UTF-8''([^;]+)$/.exec(header);
  return m ? decodeURIComponent(m[1]!) : null;
};

describe("contentDisposition", () => {
  it("sends a plain ASCII name once, as it is", () => {
    expect(contentDisposition("inline", "certificate.pdf")).toBe('inline; filename="certificate.pdf"');
    expect(contentDisposition("attachment", "harbour-people-2026-10-12.csv")).toBe('attachment; filename="harbour-people-2026-10-12.csv"');
  });

  it("keeps a semicolon inside the quotes", () => {
    expect(contentDisposition("attachment", "minutes; draft 2.pdf")).toBe('attachment; filename="minutes; draft 2.pdf"');
  });

  it("gives a Latin-1 name an unaccented stand-in and the real name in filename*", () => {
    const h = contentDisposition("inline", "Café receipt.pdf");
    expect(h).toBe(`inline; filename="Cafe receipt.pdf"; filename*=UTF-8''Caf%C3%A9%20receipt.pdf`);
    expect(extName(h)).toBe("Café receipt.pdf");
  });

  it("serves a Polish name, which a raw header cannot carry", () => {
    const h = contentDisposition("inline", "Łódź certificate.pdf");
    expect(h).toBe(`inline; filename="_odz certificate.pdf"; filename*=UTF-8''%C5%81%C3%B3d%C5%BA%20certificate.pdf`);
    expect(extName(h)).toBe("Łódź certificate.pdf");
  });

  it("stands one underscore in for an emoji", () => {
    const h = contentDisposition("attachment", "📄 notes.pdf");
    expect(h).toBe(`attachment; filename="_ notes.pdf"; filename*=UTF-8''%F0%9F%93%84%20notes.pdf`);
    expect(extName(h)).toBe("📄 notes.pdf");
  });

  it("never lets a quote or backslash out of the quoted name", () => {
    const h = contentDisposition("attachment", 'The "final" draft\\v2.pdf');
    expect(h).toBe(`attachment; filename="The _final_ draft_v2.pdf"; filename*=UTF-8''The%20%22final%22%20draft%5Cv2.pdf`);
    expect(extName(h)).toBe('The "final" draft\\v2.pdf');
  });

  it("percent-encodes the apostrophe and brackets RFC 5987 does not allow bare", () => {
    const h = contentDisposition("attachment", "Zoë's notes (final).pdf");
    expect(h).toContain(`filename*=UTF-8''Zo%C3%AB%27s%20notes%20%28final%29.pdf`);
    expect(extName(h)).toBe("Zoë's notes (final).pdf");
  });

  it("drops line breaks, so a name cannot start a new header", () => {
    expect(contentDisposition("inline", "evil.pdf\r\nSet-Cookie: x=1")).toBe('inline; filename="evil.pdfSet-Cookie: x=1"');
  });

  it("sends the fallback for an empty name", () => {
    expect(contentDisposition("attachment", "")).toBe('attachment; filename="download"');
    expect(contentDisposition("inline", "   ", "evidence")).toBe('inline; filename="evidence"');
  });

  it("caps a long name at 200 characters, never splitting one", () => {
    const h = contentDisposition("attachment", "😀".repeat(300));
    expect(Array.from(extName(h)!)).toHaveLength(200);
  });

  it("always builds a header a Response accepts", () => {
    for (const name of ["certificate.pdf", "Café.pdf", "Łódź certificate.pdf", "📄 notes.pdf", 'a "b" c.pdf', "x;y.pdf", "", "日本語.pdf"]) {
      const value = contentDisposition("inline", name);
      const res = new Response("x", { headers: { "content-disposition": value } });
      expect(res.headers.get("content-disposition"), name).toBe(value);
    }
  });
});

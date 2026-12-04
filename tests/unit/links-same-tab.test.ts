// @vitest-environment happy-dom
import { Editor, generateHTML, generateJSON } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";

import { EDITOR_EXTENSIONS } from "../../src/admin/RichText";
import { BASIC_EXTENSIONS } from "../../src/admin/RichTextBasic";
import { sanitizePageHtml, sanitizeRichTextHtml } from "../../src/lib/html-sanitize";

/**
 * 🛑 EVERY LINK OPENS IN THE SAME TAB, internal and external.
 *
 * Tiptap's Link writes `target="_blank"` by default, and a configured `rel`
 * does not clear it: the shoot for the website guide stored its Internal link
 * to Find a therapist as `<a target="_blank" rel="noopener" href="/find-a-therapist">`.
 * Both sides of each assertion are real: the editors' own extension lists, run
 * by tiptap, and the sanitiser the save and the render both call.
 */

/** As the guide's shoot stored it. */
const STORED = '<p>See <a target="_blank" rel="noopener" href="/find-a-therapist">Find a therapist</a>.</p>';

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe("a link the editor writes", () => {
  for (const [name, extensions] of [
    ["the page editor", EDITOR_EXTENSIONS],
    ["the event description editor", BASIC_EXTENSIONS],
  ] as const) {
    it(`🛑 carries no target in ${name}, internal or external`, () => {
      editor = new Editor({ extensions: [...extensions], content: "<p>Find a therapist</p><p>UKCP</p>" });
      editor.chain().setTextSelection({ from: 1, to: 17 }).setLink({ href: "/find-a-therapist" }).run();
      editor.chain().setTextSelection({ from: 19, to: 23 }).setLink({ href: "https://www.psychotherapy.org.uk" }).run();
      const html = editor.getHTML();
      expect(html).toContain('href="/find-a-therapist"');
      expect(html).toContain('href="https://www.psychotherapy.org.uk"');
      expect(html).not.toContain("target");
    });

    it(`drops the target a stored or pasted link brings into ${name}`, () => {
      const html = generateHTML(generateJSON(STORED, [...extensions]), [...extensions]);
      expect(html).toContain('href="/find-a-therapist"');
      expect(html).not.toContain("target");
    });
  }

  it("keeps an internal link's page id while dropping its target", () => {
    const stored = '<p><a target="_blank" href="#" data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5">Our history</a></p>';
    const html = generateHTML(generateJSON(stored, EDITOR_EXTENSIONS), EDITOR_EXTENSIONS);
    expect(html).toContain('data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5"');
    expect(html).not.toContain("target");
  });
});

describe("a body already saved with target=\"_blank\"", () => {
  it("🛑 renders without it: the page renderer sanitises every body it serves", () => {
    expect(sanitizePageHtml(STORED)).toBe('<p>See <a rel="noopener" href="/find-a-therapist">Find a therapist</a>.</p>');
  });

  it("keeps an outbound link's hardening, without the target", () => {
    expect(sanitizePageHtml('<a href="https://x.example" target="_blank">x</a>')).toBe('<a href="https://x.example" rel="noopener nofollow ugc">x</a>');
  });

  it("is cleaned the same way in an event description", () => {
    expect(sanitizeRichTextHtml('<p><a href="https://x.example" target="_blank">x</a></p>')).toBe('<p><a href="https://x.example" rel="noopener nofollow ugc">x</a></p>');
  });
});

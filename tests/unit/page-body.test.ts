import { describe, expect, it } from "vitest";

import { bodyFolderIds, splitPageBody, withLiveFigures } from "../../src/lib/page-body";

describe("splitting a page body", () => {
  it("returns plain prose as a single html segment", () => {
    expect(splitPageBody("<p>Hello</p>")).toEqual([{ kind: "html", html: "<p>Hello</p>" }]);
  });

  it("cuts at a documents placeholder and keeps the prose either side, in order", () => {
    const segs = splitPageBody(`<p>Before</p><div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div><p>After</p>`);
    expect(segs).toEqual([
      { kind: "html", html: "<p>Before</p>" },
      { kind: "documents", folderId: "756deb15-33cd-4706-aefd-f573e3bef34b" },
      { kind: "html", html: "<p>After</p>" },
    ]);
  });

  it("handles several placeholders, of both kinds", () => {
    // /bursary is the real shape: prose, a donation form, more prose, a form list.
    const segs = splitPageBody(
      `<h2>Give</h2><div data-block="embed" data-embed="donate-bursary"></div><h2>Apply</h2><div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div>`,
    );
    expect(segs.map((s) => s.kind)).toEqual(["html", "embed", "html", "documents"]);
  });

  it("🛑 DROPS a placeholder nobody can resolve, rather than rendering a blank gap", () => {
    // An unknown category would otherwise reach the page as an empty div: a hole
    // in the layout that says nothing about why it is there.
    expect(splitPageBody('<div data-block="documents" data-folder="not-a-uuid"></div>')).toEqual([]);
    // A page still on `data-category` has not been converted. Rendering nothing
    // makes that visible; guessing a folder from the old name would not.
    expect(splitPageBody('<div data-block="documents" data-category="policy"></div>')).toEqual([]);
    expect(splitPageBody('<div data-block="embed" data-embed="invented"></div>')).toEqual([]);
  });

  it("ignores attribute order and extra attributes", () => {
    const segs = splitPageBody(`<div id="x" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b" data-block="documents"></div>`);
    expect(segs).toEqual([{ kind: "documents", folderId: "756deb15-33cd-4706-aefd-f573e3bef34b" }]);
  });

  it("lists the folders a body needs, deduped, so the page fetches once", () => {
    const html = `<div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div><div data-block="documents" data-folder="9a1c33e0-2b7f-4c11-9d55-1e2f3a4b5c6d"></div><div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div>`;
    expect(bodyFolderIds(html)).toEqual(["756deb15-33cd-4706-aefd-f573e3bef34b", "9a1c33e0-2b7f-4c11-9d55-1e2f3a4b5c6d"]);
  });

  it("drops whitespace-only gaps between placeholders", () => {
    const segs = splitPageBody(`<div data-block="embed" data-embed="donate-general"></div>\n  \n<div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div>`);
    expect(segs.map((s) => s.kind)).toEqual(["embed", "documents"]);
  });
});

describe("live figures", () => {
  it("substitutes a number into the sentence", () => {
    expect(withLiveFigures('<p>We list <span data-figure="listedTherapists"></span> therapists.</p>', { listedTherapists: 217 })).toBe(
      "<p>We list 217 therapists.</p>",
    );
  });

  it("removes a figure with no value, so the sentence's own grammar is the clue", () => {
    // The span is empty in storage, so leaving it would give "We list
    // therapists" with a double space — which reads as a typo, not a fault.
    expect(withLiveFigures('<p>We list <span data-figure="activeMembers"></span> members.</p>', {})).toBe("<p>We list  members.</p>");
  });

  it("removes a figure kind it does not know", () => {
    expect(withLiveFigures('<p>x<span data-figure="invented"></span>y</p>', { listedTherapists: 1 })).toBe("<p>xy</p>");
  });

  it("substitutes every occurrence, not just the first", () => {
    const out = withLiveFigures('<span data-figure="activeMembers"></span> and <span data-figure="activeMembers"></span>', { activeMembers: 700 });
    expect(out).toBe("700 and 700");
  });

  it("leaves a zero alone rather than treating it as missing", () => {
    // A Society with no listed therapists is a real state, and "0" is the truth.
    expect(withLiveFigures('<span data-figure="listedTherapists"></span>', { listedTherapists: 0 })).toBe("0");
  });
});

/**
 * A button, a "send us a message" form and an events teaser. Each carries its
 * own settings in the placeholder, beyond which-one-is-it, so what the body
 * says and what the page renders can disagree in more ways.
 */
describe("a button placeholder", () => {
  const PAGE = "3d1a7b2c-9f8e-4d6a-b5c4-0e1f2a3b4c5d";

  it("carries its words, its address and which of the two styles it is", () => {
    const segs = splitPageBody('<div data-block="button" data-label="Give to the Society" data-href="/donate" data-variant="primary"></div>');
    expect(segs).toEqual([{ kind: "button", label: "Give to the Society", href: "/donate", pageId: null, variant: "primary" }]);
  });

  it("keeps the page id, so the button follows a page that moves", () => {
    const segs = splitPageBody(`<div data-block="button" data-label="Join" data-href="/membership" data-page-id="${PAGE}" data-variant="secondary"></div>`);
    expect(segs).toEqual([{ kind: "button", label: "Join", href: "/membership", pageId: PAGE, variant: "secondary" }]);
  });

  it("decodes the label, because a label is prose and prose has ampersands in it", () => {
    // What the sanitiser actually stores for "Events & training".
    const segs = splitPageBody('<div data-block="button" data-label="Events &amp; training" data-href="/events" data-variant="primary"></div>');
    expect(segs[0]).toMatchObject({ label: "Events & training" });
  });

  it("🛑 REFUSES an address the renderer would put in an href", () => {
    // A block's URL never meets the sanitiser — it is an attribute the renderer
    // writes, not markup the sanitiser cleans — so `javascript:` would reach a
    // live page. The whole button goes: a dead control that looks live is worse
    // than a missing one.
    expect(splitPageBody('<div data-block="button" data-label="Click" data-href="javascript:alert(1)" data-variant="primary"></div>')).toEqual([]);
    // Protocol-relative leaves the site while looking internal.
    expect(splitPageBody('<div data-block="button" data-label="Click" data-href="//evil.example" data-variant="primary"></div>')).toEqual([]);
  });

  it("drops a button with no words, which is a coloured rectangle", () => {
    expect(splitPageBody('<div data-block="button" data-label="" data-href="/donate" data-variant="primary"></div>')).toEqual([]);
  });

  it("falls back to the main style rather than dropping an unknown one", () => {
    // The words and the address are the content; a style nobody recognises is
    // not a reason to lose them.
    expect(splitPageBody('<div data-block="button" data-label="Give" data-href="/donate" data-variant="rainbow"></div>')[0]).toMatchObject({ variant: "primary" });
  });
});

describe("a send-us-a-message placeholder", () => {
  it("carries the recipient KEY, never an address", () => {
    expect(splitPageBody('<div data-block="contact" data-recipient="membership"></div>')).toEqual([{ kind: "contact", recipient: "membership" }]);
  });

  it("🛑 DROPS an unknown recipient rather than defaulting to the office", () => {
    // A form quietly writing to a different mailbox from the one the page names
    // is worse than a page visibly missing its form.
    expect(splitPageBody('<div data-block="contact" data-recipient="chairman"></div>')).toEqual([]);
    expect(splitPageBody('<div data-block="contact"></div>')).toEqual([]);
  });
});

describe("an events teaser placeholder", () => {
  it("carries how many", () => {
    expect(splitPageBody('<div data-block="events" data-count="3"></div>')).toEqual([{ kind: "events", count: 3 }]);
  });

  it("clamps a count a body should not be able to ask for", () => {
    // A hand-edited body, or an older shape, must not turn into five hundred
    // database rows on a public page.
    expect(splitPageBody('<div data-block="events" data-count="500"></div>')).toEqual([{ kind: "events", count: 6 }]);
    expect(splitPageBody('<div data-block="events" data-count="0"></div>')).toEqual([{ kind: "events", count: 1 }]);
    expect(splitPageBody('<div data-block="events" data-count="-4"></div>')).toEqual([{ kind: "events", count: 1 }]);
  });

  it("shows three when nothing says otherwise", () => {
    expect(splitPageBody('<div data-block="events"></div>')).toEqual([{ kind: "events", count: 3 }]);
    expect(splitPageBody('<div data-block="events" data-count="lots"></div>')).toEqual([{ kind: "events", count: 3 }]);
  });
});

describe("the new placeholders sit in a page with the old ones", () => {
  it("cuts at all of them, in order", () => {
    const segs = splitPageBody(
      `<h2>Support us</h2><div data-block="button" data-label="Give" data-href="/donate" data-variant="primary"></div>` +
        `<p>Or write to us.</p><div data-block="contact" data-recipient="office"></div>` +
        `<div data-block="events" data-count="3"></div><div data-block="embed" data-embed="society-facts"></div>`,
    );
    expect(segs.map((s) => s.kind)).toEqual(["html", "button", "html", "contact", "events", "embed"]);
  });
});

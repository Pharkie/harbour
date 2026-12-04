import { describe, expect, it } from "vitest";

import { descriptionToHtml } from "../../src/lib/event-description.js";
import { descriptionForAdmin } from "../../src/services/events.js";

// The admin editor's description is rendered with `dangerouslySetInnerHTML`
// (admin/event/DetailsTab.tsx). A value that only LOOKS like editor HTML, such
// as a WordPress-imported description starting with a literal `<p `, never went
// through the editor's sanitiser on write, so the read sanitises it too.
describe("the description the admin editor loads", () => {
  it("strips script, handlers and unknown tags from rich-looking text", () => {
    const hostile = '<p onclick="steal()">Welcome</p><img src=x onerror="alert(1)"><script>alert(2)</script><p><a href="javascript:alert(3)">link</a></p>';
    const out = descriptionForAdmin(hostile);
    expect(out).toContain("Welcome");
    expect(out).not.toMatch(/onclick|onerror|<script|<img|javascript:/i);
  });

  it("leaves editor HTML, already sanitised on write, exactly as it was", () => {
    const saved = "<p>Join us for <strong>a day</strong> of papers.</p><h4>Venue</h4><ul><li>Regent’s University</li></ul>";
    expect(descriptionForAdmin(saved)).toBe(saved);
  });

  it("leaves legacy plain text as descriptionToHtml makes it, so the editor still matches", () => {
    const legacy = "First line\nsecond line\n\nA <b>bold</b> claim & more";
    expect(descriptionForAdmin(legacy)).toBe(descriptionToHtml(legacy));
    expect(descriptionForAdmin(null)).toBe("");
  });
});

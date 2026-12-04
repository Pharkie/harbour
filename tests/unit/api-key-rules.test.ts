import { describe, expect, it } from "vitest";

import { classifyKeyRequest, keyMayNotUse, normaliseKeyPath } from "../../src/lib/api-key-limits.js";
import { blocksOnOrigin } from "../../src/lib/origin-check.js";

// The rules in front of a request made with an API key that need no database:
// the CSRF origin check skips a bearer request and nothing else, the paths a
// key may never use, and what Harbour keeps to itself or counts as a sensitive write.

const origin = new URL("https://harbour.example/api/members/abc");
const formPost = (url: URL, headers: Record<string, string> = {}) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "a=1" });

describe("the CSRF origin check and bearer requests", () => {
  it("blocks a cross-site form post carrying no key", () => {
    expect(blocksOnOrigin(formPost(origin, { origin: "https://evil.example" }), origin)).toBe(true);
  });
  it("skips the check for a bearer request on /api", () => {
    expect(blocksOnOrigin(formPost(origin, { authorization: "Bearer hbk_x" }), origin)).toBe(false);
  });
  it("still checks a bearer-looking request off /api, a non-bearer Authorization, and a bearer that is not a key", () => {
    const page = new URL("https://harbour.example/account/details");
    expect(blocksOnOrigin(formPost(page, { authorization: "Bearer hbk_x" }), page)).toBe(true);
    expect(blocksOnOrigin(formPost(origin, { authorization: "Basic dXNlcjpwYXNz" }), origin)).toBe(true);
    // Outline's OIDC access token, or anything else not starting hbk_.
    expect(blocksOnOrigin(formPost(origin, { origin: "https://evil.example", authorization: "Bearer oidc-token" }), origin)).toBe(true);
  });
});

describe("paths a key may never use", () => {
  it.each(["/api/account/api-keys", "/api/account/2fa/disable", "/api/account/password", "/api/auth/logout", "/api/api-keys/pause-all", "/api/members/1/role", "/api/members/1/password", "/api/members/1/2fa-reset", "/api/members/1/ai-access"])(
    "%s is cookie-only",
    (p) => expect(keyMayNotUse("POST", p)).toBe(true),
  );
  it("leaves the agent tools open, and nothing else (tools only)", () => {
    expect(keyMayNotUse("POST", "/api/mcp")).toBe(false);
    expect(keyMayNotUse("POST", "/api/mcp/tools/update_contact_details/1")).toBe(false);
    expect(keyMayNotUse("PATCH", "/api/members/1")).toBe(true);
    expect(keyMayNotUse("GET", "/api/events")).toBe(true);
  });
  it("normalises an encoded, doubled or capitalised path before matching", () => {
    for (const p of ["/api/%61ccount/api-keys", "/api//account/api-keys", "/API/Account/api-keys/"]) expect(keyMayNotUse("POST", normaliseKeyPath(p)!)).toBe(true);
    expect(normaliseKeyPath("/api/%E0%A4%A")).toBeNull();
  });
});

describe("what a keyed request is", () => {
  const cls = (method: string, path: string, body: Record<string, unknown> = {}) => {
    const c = classifyKeyRequest(method, path, body);
    if (c.refused) throw new Error(`refused: ${method} ${path}`);
    return c;
  };
  it("runs a whole-register export, a write naming many items, and a draft's lists", () => {
    expect(cls("GET", "/api/mcp/tools/export_people_csv").alone).toBeNull();
    expect(cls("GET", "/api/mcp/tools/export_attendees_csv").alone).toBeNull();
    const ids = Array.from({ length: 50 }, (_, i) => i);
    for (const route of ["organise_files/1", "update_event_draft/1", "mark_attendance/1", "bulk_update_articles"]) {
      const c = cls("POST", `/api/mcp/tools/${route}`, { ids });
      expect(c.alone, route).toBeNull();
      // Each still counts toward the key's bulk limits.
      expect(c.items, route).toHaveLength(ids.length);
    }
  });
  it("keeps to Harbour what no undo reaches, and runs the rest", () => {
    const id = "0b5d5f3e-1111-4222-8333-944455556666";
    // A journal article off the site, new or not, and many of them: runs.
    expect(cls("POST", `/api/mcp/tools/change_article/${id}`, { article_id: id, title: "T" }).alone).toBeNull();
    expect(cls("POST", "/api/mcp/tools/bulk_update_articles", { article_ids: [id], access: "open" }).alone).toBeNull();
    // On the site (the handler's flag): Crossref, so Harbour's alone.
    expect(cls("POST", `/api/mcp/tools/change_article/${id}`, { article_id: id, title: "T", article_live: true }).alone?.what).toBe("change a journal article on the website, which deposits its DOI with Crossref");
    expect(cls("POST", "/api/mcp/tools/bulk_update_articles", { article_ids: [id], access: "open", articles_live: true }).alone).not.toBeNull();
    // A renewal's private note runs; one the member sees, and the rest, are Harbour's.
    const items = `/api/mcp/tools/ukcp_renewal_items/${id}`;
    expect(cls("POST", items, { renewal_id: id, action: "add_note", note: "n" }).alone).toBeNull();
    expect(cls("POST", items, { renewal_id: id, action: "add_note", note: "n", shared: true }).alone).not.toBeNull();
    for (const action of ["mark_fee_paid", "delete_item", "ask_supervisor"]) expect(cls("POST", items, { renewal_id: id, action }).alone, action).not.toBeNull();
    // A member's status, dates and tier run; the UKCP register is Harbour's.
    for (const tool of ["set_membership_dates", "change_membership_tier"]) expect(cls("POST", `/api/mcp/tools/${tool}/${id}`, { person_id: id }).alone, tool).toBeNull();
    expect(cls("POST", `/api/mcp/tools/set_ukcp_registration/${id}`, { person_id: id }).alone).not.toBeNull();
    // Sending, money, deletes and the wording of Harbour's own emails are Harbour's.
    for (const tool of [`send_campaign/${id}`, `cancel_event/${id}`, `delete_page/${id}`, "change_system_email", `message_person/${id}`, "file_gift_aid_claim"]) {
      expect(cls("POST", `/api/mcp/tools/${tool}`, {}).alone, tool).not.toBeNull();
    }
  });
  it("marks a sign-in email change sensitive, and names the record", () => {
    const id = "0b5d5f3e-1111-4222-8333-944455556666";
    const tool = `/api/mcp/tools/update_contact_details/${id}`;
    expect(cls("POST", tool, { person_id: id, email: "jane@example.org" })).toMatchObject({ write: true, sensitive: true, record: id });
    expect(cls("POST", tool, { person_id: id, phone: "1" }).sensitive).toBe(false);
    // A sign-in email is Harbour's alone; nothing else on the record is.
    expect(cls("POST", tool, { person_id: id, email: "jane@example.org" })).toMatchObject({ alone: { what: "change a person's sign-in email address" }, personRead: id });
    expect(cls("POST", tool, { person_id: id, phone: "1" }).alone).toBeNull();
    expect(cls("GET", `/api/mcp/tools/get_person/${id}`, {})).toMatchObject({ alone: null, personRead: id });
  });

});

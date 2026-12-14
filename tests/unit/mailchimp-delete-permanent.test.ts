import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/extensions.js", () => ({ extensionSecret: async () => "abc-us21" }));

import { deleteMemberPermanently } from "../../src/services/mailchimp.js";

// Erasure's one Mailchimp call: the permanent delete, keyed on the MD5 of the
// trimmed, lower-cased address.
describe("deleteMemberPermanently", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs delete-permanent for the hashed address", async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET" });
      return new Response(null, { status: 204 });
    });
    const md5 = createHash("md5").update("maya@example.org").digest("hex");
    expect(await deleteMemberPermanently("aud1", "  Maya@Example.org ")).toEqual({ ok: true });
    expect(calls).toEqual([{ url: `https://us21.api.mailchimp.com/3.0/lists/aud1/members/${md5}/actions/delete-permanent`, method: "POST" }]);
  });

  it("counts a contact already gone (404) as deleted, and any other refusal as a failure", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    expect(await deleteMemberPermanently("aud1", "a@example.org")).toEqual({ ok: true });
    vi.stubGlobal("fetch", async () => new Response("down", { status: 500 }));
    expect(await deleteMemberPermanently("aud1", "a@example.org")).toMatchObject({ ok: false, reason: "error" });
  });
});

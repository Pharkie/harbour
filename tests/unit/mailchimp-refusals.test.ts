import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/extensions.js", () => ({ extensionSecret: async () => "abc-us21" }));

import { reviveMember, upsertMember } from "../../src/services/mailchimp.js";

// A 400 is "do not try again", except Mailchimp's signup throttle, which it
// also answers with a 400.
describe("a Mailchimp 400", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answers = (detail: string) => vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ title: "Invalid Resource", status: 400, detail }), { status: 400 }));

  it("is retried when it is the signup throttle", async () => {
    answers("a@example.org has signed up to a lot of lists very recently; we're not allowing more signups for now");
    expect(await upsertMember("aud1", { email: "a@example.org" })).toMatchObject({ ok: false, permanent: false });
    expect(await reviveMember("aud1", "a@example.org")).toMatchObject({ ok: false, reason: "error" });
  });

  it("is otherwise permanent", async () => {
    answers("a@example.org looks fake or invalid, please enter a real email address.");
    expect(await upsertMember("aud1", { email: "a@example.org" })).toMatchObject({ ok: false, permanent: true });
    expect(await reviveMember("aud1", "a@example.org")).toEqual({ ok: true, status: "archived" });
  });
});

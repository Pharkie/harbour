import { afterEach, describe, expect, it, vi } from "vitest";

import { blocksOnOrigin } from "../../src/lib/origin-check.js";
import { trustedOrigin } from "../../src/lib/allowed-hosts.js";

// Nobody is on the do-not-email list: sendSes looks it up in the database.
vi.mock("../../src/services/email-suppression.js", () => ({ blockedAmong: async () => new Set<string>() }));

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** What sendSes puts on the wire for `msg`. */
async function wire(msg: { listUnsubscribe?: string }) {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
  vi.stubEnv("EMAIL_SENDING_ENABLED", "true");
  vi.stubEnv("EMAIL_ONLY_TO", "");
  vi.stubEnv("EMAIL_REDIRECT_TO", "");
  vi.resetModules();
  const { sendSes } = await import("../../src/services/ses.js");
  let body = "";
  globalThis.fetch = (async (input: Request) => {
    body = await input.text();
    return new Response(JSON.stringify({ MessageId: "m1" }));
  }) as unknown as typeof fetch;
  await sendSes({ to: "member@example.org", subject: "Hello", text: "Hello", ...msg });
  return JSON.parse(body) as { Content: { Simple: { Headers?: unknown } }; ListManagementOptions?: unknown };
}

describe("the mail app's unsubscribe button", () => {
  it("sends both headers, and never SES's own subscription management", async () => {
    const body = await wire({ listUnsubscribe: "https://example.org/unsubscribe?m=1&t=2" });
    expect(body.Content.Simple.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: "<https://example.org/unsubscribe?m=1&t=2>" },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
    expect(body.ListManagementOptions).toBeUndefined();
  });

  it("sends neither on a message with no unsubscribe address", async () => {
    expect((await wire({})).Content.Simple.Headers).toBeUndefined();
  });
});

describe("the origin check and the one-click POST", () => {
  const post = (path: string, method = "POST") => {
    const url = new URL(path, "http://localhost:4321");
    return blocksOnOrigin(new Request(url, { method, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://mail.example" } }), url);
  };

  it("lets a mail provider's POST through to /unsubscribe", () => {
    expect(trustedOrigin(new URL("http://localhost:4321"))).not.toBe("https://mail.example");
    expect(post("/unsubscribe?m=1&t=2")).toBe(false);
  });

  it("refuses its neighbours, and other methods there", () => {
    for (const path of ["/unsubscribe/", "/unsubscribe/x", "/unsubscribed", "/api/unsubscribe", "/email-preferences", "/api/email-preferences"]) expect(post(path), path).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(post("/unsubscribe", method), method).toBe(true);
  });
});

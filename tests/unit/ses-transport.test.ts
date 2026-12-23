import { afterEach, describe, expect, it, vi } from "vitest";

// What goes over the wire to SES, and how often.
//
// 🛑 ONE REQUEST PER SEND. aws4fetch re-sends every 429 and 5xx up to ten
// times by default, outside bulk-send's limiter: a throttle the limiter is meant
// to back off from gets hammered instead, and a 5xx SES returned after
// accepting the message goes out again. services/bulk-send.ts is the one retry
// layer, so sendSes must hand back the first answer it gets.
//
// The keys are strings and `globalThis.fetch` is replaced, so nothing reaches
// AWS. Assigned rather than spied: aws4fetch signs and then calls the global
// `fetch`, and under Bun a spy did not take (tests/unit/storage.test.ts).

// Nobody is on the do-not-email list: sendSes looks it up in the database, and
// this file must pass where there is none (GitHub's runner has no tables).
vi.mock("../../src/services/email-suppression.js", () => ({ blockedAmong: async () => new Set<string>() }));

const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
} as const;

const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};

async function load() {
  for (const k of [...Object.keys(ENV), "EMAIL_REDIRECT_TO", "EMAIL_ONLY_TO"]) saved[k] = process.env[k];
  Object.assign(process.env, ENV);
  delete process.env.EMAIL_REDIRECT_TO;
  delete process.env.EMAIL_ONLY_TO;
  vi.resetModules();
  return import("../../src/services/ses.js");
}

/** Answer every request with `status`, and count them. */
function answer(status: number, headers: Record<string, string> = {}) {
  const calls: Request[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    calls.push(input as Request);
    return Promise.resolve(new Response(JSON.stringify({ message: "nope" }), { status, headers }));
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const msg = { to: "member@example.org", subject: "Your renewal", text: "Hello" };

describe("sendSes", () => {
  it("sends a throttled message ONCE and reports the throttle", async () => {
    const ses = await load();
    const calls = answer(429, { "x-amzn-errortype": "TooManyRequestsException" });
    expect(await ses.sendSes(msg)).toMatchObject({ ok: false, reason: "throttled" });
    expect(calls).toHaveLength(1);
  });

  it("sends ONCE on a 5xx, which bulk-send then retries itself", async () => {
    const ses = await load();
    const calls = answer(503);
    expect(await ses.sendSes(msg)).toMatchObject({ ok: false, reason: "transient" });
    expect(calls).toHaveLength(1);
  });

  it("reads a connection that never answered as transient", async () => {
    // What the deadline's abort looks like to sendSes. Retrying is right: the
    // message may not have arrived.
    const ses = await load();
    globalThis.fetch = (() => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))) as unknown as typeof fetch;
    expect(await ses.sendSes(msg)).toMatchObject({ ok: false, reason: "transient" });
  });
});

describe("one delivery mode at a time", () => {
  it("sends NOTHING when EMAIL_ONLY_TO and EMAIL_REDIRECT_TO are both set, and reads as switched off", async () => {
    const ses = await load();
    const calls = answer(200);
    process.env.EMAIL_ONLY_TO = "staff";
    process.env.EMAIL_REDIRECT_TO = "alan@example.org";
    expect(ses.isSendingEnabled()).toBe(false);
    expect(await ses.sendSes(msg)).toMatchObject({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("sends NOTHING when EMAIL_ONLY_TO holds a value it does not know", async () => {
    const ses = await load();
    const calls = answer(200);
    process.env.EMAIL_ONLY_TO = "committee";
    expect(ses.isSendingEnabled()).toBe(false);
    expect(await ses.sendSes(msg)).toMatchObject({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });
});

describe("the headers on the wire", () => {
  it("keeps a CR or LF in a visitor's name out of the subject, the From and the Reply-To", async () => {
    // The relays write `Event enquiry from ${name}`, and a hand-posted form can
    // put anything in `name`. Each header must stay one line.
    const ses = await load();
    const calls = answer(200);
    await ses.sendSes({
      to: "office@example.org",
      subject: "Event enquiry from Ada\r\nBcc: everyone@example.org",
      text: "Hello",
      from: "Example Society\r\nBcc: x@example.org <noreply@example.org>",
      replyTo: "ada@example.org\nBcc: y@example.org",
    });
    expect(calls).toHaveLength(1);
    const body = JSON.parse(await calls[0]!.text()) as {
      FromEmailAddress: string;
      ReplyToAddresses: string[];
      Content: { Simple: { Subject: { Data: string } } };
    };
    expect(body.Content.Simple.Subject.Data).toBe("Event enquiry from Ada Bcc: everyone@example.org");
    for (const header of [body.Content.Simple.Subject.Data, body.FromEmailAddress, ...body.ReplyToAddresses]) expect(header).not.toMatch(/[\r\n]/);
  });
});

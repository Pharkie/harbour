import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * WHOSE TOPIC /api/email/events IS WILLING TO JOIN.
 *
 * 🛑 A VALID SIGNATURE PROVES THE MESSAGE CAME FROM AMAZON, NOT FROM THE SOCIETY'S
 * AMAZON. Anyone with an AWS account can make a topic, subscribe
 * `https://.../api/email/events` to it and have SNS send a genuinely
 * AWS-signed `SubscriptionConfirmation`. The signature verifies. The TopicArn
 * pin is the only thing that says "ours", and `SES_SNS_TOPIC_ARN` is unset on
 * every developer machine. Skipping the pin when it is unset would confirm the
 * subscription and then process that stranger's `Bounce` and `Complaint`
 * notifications as Harbour's own, suppressing whichever member addresses they
 * named.
 *
 * So the handshake and every notification are refused with no ARN configured. The signature is
 * mocked here on purpose: what is under test is the route's decision about the
 * TOPIC, and `sns-verify.test.ts` is where the cryptography is tested.
 */

const applySesEvent = vi.fn();
vi.mock("../../src/services/email-events.js", () => ({ applySesEvent }));

const verifySnsMessage = vi.fn(async () => true);
vi.mock("../../src/lib/sns-verify.js", () => ({ verifySnsMessage }));

const OURS = "arn:aws:sns:eu-west-2:123456789012:harbour-ses-events";
const THEIRS = "arn:aws:sns:us-east-1:999999999999:not-the-sea";

/** The route reads SES_SNS_TOPIC_ARN once, at module load, so each case gets a
 *  fresh module with the environment it is about. */
async function routeWith(topic: string | undefined): Promise<typeof import("../../src/pages/api/email/events.js")> {
  vi.resetModules();
  if (topic === undefined) delete process.env.SES_SNS_TOPIC_ARN;
  else process.env.SES_SNS_TOPIC_ARN = topic;
  return import("../../src/pages/api/email/events.js");
}

const post = (body: unknown): Request =>
  new Request("https://harbour.example/api/email/events", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

const confirmation = (topicArn: string) => ({
  Type: "SubscriptionConfirmation",
  TopicArn: topicArn,
  SubscribeURL: "https://sns.eu-west-2.amazonaws.com/?Action=ConfirmSubscription&Token=tok",
  Token: "tok",
  Message: "Please confirm",
  MessageId: "m1",
  Timestamp: "2026-09-06T00:00:00.000Z",
});

/** Stands in for the SubscribeURL fetch — and records the address, because the
 *  refusal is about WHERE the confirmation would have gone. */
const fetchSpy = vi.fn(async (url: string | URL) => new Response(String(url)));
const originalEnv = process.env.SES_SNS_TOPIC_ARN;

beforeEach(() => {
  fetchSpy.mockClear();
  applySesEvent.mockClear();
  verifySnsMessage.mockClear();
  verifySnsMessage.mockResolvedValue(true);
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalEnv === undefined) delete process.env.SES_SNS_TOPIC_ARN;
  else process.env.SES_SNS_TOPIC_ARN = originalEnv;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an APIRoute's context; the handler reads only `request`.
const call = (route: { POST: (ctx: any) => Promise<Response> | Response }, req: Request) => route.POST({ request: req } as any);

describe("/api/email/events — the subscription handshake", () => {
  it("🛑 refuses to confirm ANY topic while SES_SNS_TOPIC_ARN is unset, and fetches no SubscribeURL", async () => {
    const route = await routeWith(undefined);

    const res = await call(route, post(confirmation(THEIRS)));

    expect(res.status).toBe(403);
    // The confirmation is a fetch of AWS's SubscribeURL. Not making it is the
    // whole fix — a confirmed subscription is not something you can un-confirm
    // from here.
    expect(fetchSpy, "no SubscribeURL was fetched").not.toHaveBeenCalled();
  });

  it("confirms the Society's own topic", async () => {
    const route = await routeWith(OURS);

    const res = await call(route, post(confirmation(OURS)));

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("sns.eu-west-2.amazonaws.com");
  });

  it("refuses a stranger's topic even with the ARN configured — that pin already worked", async () => {
    const route = await routeWith(OURS);

    const res = await call(route, post(confirmation(THEIRS)));

    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still refuses an unsigned message before it ever reaches the topic rules", async () => {
    verifySnsMessage.mockResolvedValue(false);
    const route = await routeWith(OURS);

    const res = await call(route, post(confirmation(OURS)));

    expect(res.status).toBe(403);
    expect(await res.text()).toBe("bad signature");
  });

  it("a notification on our own topic is still processed", async () => {
    const route = await routeWith(OURS);

    const res = await call(
      route,
      post({
        Type: "Notification",
        TopicArn: OURS,
        Message: JSON.stringify({ eventType: "Bounce", mail: { messageId: "abc", destination: ["a@example.org"] }, bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "a@example.org" }] } }),
      }),
    );

    expect(res.status).toBe(200);
    expect(applySesEvent).toHaveBeenCalledWith({ eventType: "Bounce", messageId: "abc", bounceType: "Permanent", destination: ["a@example.org"], recipients: ["a@example.org"] });
  });

  it("🛑 refuses a notification while SES_SNS_TOPIC_ARN is unset", async () => {
    const route = await routeWith(undefined);

    const res = await call(route, post({ Type: "Notification", TopicArn: THEIRS, Message: JSON.stringify({ eventType: "Complaint", mail: { messageId: "x", destination: ["a@example.org"] } }) }));

    expect(res.status).toBe(403);
    expect(applySesEvent).not.toHaveBeenCalled();
  });
});

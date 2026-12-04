import { createSign, generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { canonicalString, isValidSigningCertUrl, verifySnsMessage } from "../../src/lib/sns-verify.js";

describe("isValidSigningCertUrl", () => {
  it("accepts only https SNS hosts on amazonaws.com", () => {
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com/SimpleNotificationService-abc.pem")).toBe(true);
    expect(isValidSigningCertUrl("https://sns.us-east-1.amazonaws.com/x.pem")).toBe(true);
  });
  it("rejects http, look-alike, and non-SNS hosts (anti-SSRF/forgery)", () => {
    expect(isValidSigningCertUrl("http://sns.eu-west-2.amazonaws.com/x.pem")).toBe(false);
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com.evil.com/x.pem")).toBe(false);
    expect(isValidSigningCertUrl("https://evil.com/x.pem")).toBe(false);
    expect(isValidSigningCertUrl("https://s3.amazonaws.com/x.pem")).toBe(false);
    expect(isValidSigningCertUrl("not a url")).toBe(false);
  });
  it("🛑 wants ONE path segment ending .pem, not merely a path ending in one", () => {
    // AWS's own published validator (`sns-validator`) tests only
    // `path.substr(-4) === '.pem'` alongside the host pattern. We are stricter:
    // the fetch is made on an unauthenticated caller's say-so, and a suffix test
    // admits any amount of path in front of it.
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com/certs/deep/x.pem")).toBe(false);
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com/SimpleNotificationService-abc")).toBe(false);
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com/")).toBe(false);
    // A query string names no different file, so it is not a reason to refuse.
    expect(isValidSigningCertUrl("https://sns.eu-west-2.amazonaws.com/x.pem?v=2")).toBe(true);
  });
});

describe("the signing-certificate cache", () => {
  /**
   * 🛑 THE CERTIFICATE CACHE IS BOUNDED, KEYED ON THE CERTIFICATE AND NOT THE
   * CALLER'S SPELLING OF ITS URL, AND FILLED ONLY AFTER A SIGNATURE VERIFIES.
   * /api/email/events takes an unauthenticated POST; a cache keyed on the URL as
   * sent would fetch the same certificate under a fresh key for `…/x.pem?1`,
   * `…/x.pem?2`, `…/x.pem?3` and keep every one for the life of the process.
   *
   * `createVerify` accepts a public key PEM as readily as a certificate, so the
   * "cert" the stubbed fetch serves here is a real RSA public key and the
   * signatures are real. Nothing in this file touches the network.
   */
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

  const message = (certUrl: string, id = "m1") => ({
    Type: "Notification",
    Message: "hello",
    MessageId: id,
    Timestamp: "2026-09-06T00:00:00.000Z",
    TopicArn: "arn:aws:sns:eu-west-2:1:t",
    SignatureVersion: "2",
    SigningCertURL: certUrl,
  });

  /** The same message with a signature over its own canonical string. */
  const signedMessage = (certUrl: string, id = "m1") => {
    const msg = message(certUrl, id);
    const signer = createSign("RSA-SHA256");
    signer.update(canonicalString(msg)!, "utf8");
    return { ...msg, Signature: signer.sign(privateKey, "base64") };
  };

  const url = (path: string) => `https://sns.eu-west-2.amazonaws.com/${path}`;

  /** A fresh module, so each case starts with an empty cache. */
  async function freshVerifier(): Promise<typeof import("../../src/lib/sns-verify.js")> {
    vi.resetModules();
    return import("../../src/lib/sns-verify.js");
  }

  const fetched: string[] = [];
  const stubFetch = () => {
    fetched.length = 0;
    vi.stubGlobal("fetch", async (u: string) => {
      fetched.push(String(u));
      return new Response(PEM, { status: 200 });
    });
  };

  afterEach(() => vi.unstubAllGlobals());

  it("fetches a certificate once and reuses it", async () => {
    const { verifySnsMessage: verify } = await freshVerifier();
    stubFetch();

    expect(await verify(signedMessage(url("SimpleNotificationService-a.pem")))).toBe(true);
    expect(await verify(signedMessage(url("SimpleNotificationService-a.pem"), "m2"))).toBe(true);

    expect(fetched).toHaveLength(1);
  });

  it("🛑 a query string is not a new certificate, and must not be a new cache entry", async () => {
    const { verifySnsMessage: verify } = await freshVerifier();
    stubFetch();

    for (let i = 0; i < 25; i += 1) {
      expect(await verify(signedMessage(url(`SimpleNotificationService-b.pem?pad=${i}`), `m${i}`)), `spelling ${i}`).toBe(true);
    }

    expect(fetched, "one certificate, one fetch, whatever the caller wrote after the ?").toHaveLength(1);
  });

  it("🛑 caches only after the signature verifies, so a forger cannot fill it", async () => {
    const { verifySnsMessage: verify } = await freshVerifier();
    stubFetch();

    // A real AWS cert URL, a signature that is not over this message.
    const forged = { ...signedMessage(url("SimpleNotificationService-c.pem")), Message: "tampered" };
    expect(await verify(forged)).toBe(false);
    expect(fetched, "it was fetched to be checked against").toHaveLength(1);

    // Nothing was kept, so the next message pays for its own fetch.
    expect(await verify(signedMessage(url("SimpleNotificationService-c.pem"), "m2"))).toBe(true);
    expect(fetched).toHaveLength(2);
  });

  it("🛑 holds at most eight certificates, oldest out first", async () => {
    const { verifySnsMessage: verify } = await freshVerifier();
    stubFetch();

    // Nine distinct, genuinely-verifying certificates. SNS has one or two in
    // play at a time, so nine is already far past anything real.
    for (let i = 0; i < 9; i += 1) {
      expect(await verify(signedMessage(url(`SimpleNotificationService-${i}.pem`), `m${i}`)), `cert ${i}`).toBe(true);
    }
    expect(fetched).toHaveLength(9);

    // The eighth is still held — no fetch.
    expect(await verify(signedMessage(url("SimpleNotificationService-8.pem"), "again"))).toBe(true);
    expect(fetched).toHaveLength(9);

    // The first was evicted, so it is fetched again.
    expect(await verify(signedMessage(url("SimpleNotificationService-0.pem"), "again"))).toBe(true);
    expect(fetched).toHaveLength(10);
  });
});

describe("canonicalString", () => {
  it("orders Notification fields and includes Subject only when present", () => {
    const withSubject = canonicalString({ Type: "Notification", Message: "m", MessageId: "id", Subject: "s", Timestamp: "t", TopicArn: "arn" });
    expect(withSubject).toBe("Message\nm\nMessageId\nid\nSubject\ns\nTimestamp\nt\nTopicArn\narn\nType\nNotification\n");
    const noSubject = canonicalString({ Type: "Notification", Message: "m", MessageId: "id", Timestamp: "t", TopicArn: "arn" });
    expect(noSubject).toBe("Message\nm\nMessageId\nid\nTimestamp\nt\nTopicArn\narn\nType\nNotification\n");
  });
  it("uses the SubscribeURL/Token order for SubscriptionConfirmation", () => {
    const s = canonicalString({ Type: "SubscriptionConfirmation", Message: "m", MessageId: "id", SubscribeURL: "u", Timestamp: "t", Token: "tok", TopicArn: "arn" });
    expect(s).toBe("Message\nm\nMessageId\nid\nSubscribeURL\nu\nTimestamp\nt\nToken\ntok\nTopicArn\narn\nType\nSubscriptionConfirmation\n");
  });
  it("returns null for an unknown type", () => {
    expect(canonicalString({ Type: "Nonsense" })).toBeNull();
  });
});

describe("verifySnsMessage — fail-closed", () => {
  it("rejects a message with no signature or a bad cert URL without any network call", async () => {
    await expect(verifySnsMessage({ Type: "Notification", Message: "m" })).resolves.toBe(false);
    await expect(verifySnsMessage({ Type: "Notification", Message: "m", Signature: "x", SigningCertURL: "https://evil.com/x.pem" })).resolves.toBe(false);
  });
});

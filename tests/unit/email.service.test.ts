import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isEmailAddress } from "../../src/lib/email-address.js";
import { isTestEmail } from "../../src/lib/test-recipients.js";
import { isEmailConfigured, normaliseRecipients, sendEmail } from "../../src/services/email.js";

// The email layer is dormant without AWS creds + EMAIL_SENDING_ENABLED (the CI/dev
// default), so sendEmail short-circuits before any SES call. normaliseRecipients is pure
// and carries the real logic worth pinning.
describe("email — configuration", () => {
  it("reports not-configured when no key is in the env", () => {
    expect(isEmailConfigured()).toBe(false);
  });

  it("sendEmail is a no-op that reports not_configured (never throws, never sends)", async () => {
    await expect(sendEmail({ to: "a@example.com", subject: "Hi", text: "Body" })).resolves.toEqual({ ok: false, reason: "not_configured" });
  });
});

describe("normaliseRecipients", () => {
  it("trims, lower-cases, and dedupes", () => {
    expect(normaliseRecipients([" A@Example.com ", "a@example.com", "C@Example.net"])).toEqual(["a@example.com", "c@example.net"]);
  });

  it("accepts a single string", () => {
    expect(normaliseRecipients("Person@Example.org")).toEqual(["person@example.org"]);
  });

  it("drops anything that isn't a plausible address", () => {
    expect(normaliseRecipients(["not-an-email", "", "  ", "two@signs@bad", "good@example.com"])).toEqual(["good@example.com"]);
  });

  it("returns an empty list when there are no valid recipients", () => {
    expect(normaliseRecipients(["", "nope"])).toEqual([]);
  });
});

// THE GATE THAT SENDS IS NOT LOOSER THAN THE FORMS IN FRONT OF IT.
//
// `normaliseRecipients` refuses a dotless "a@b", as every form does. The
// forms all run first, but a chokepoint that relies on its callers
// validating before calling is not a chokepoint.
//
// Every address stored in production passes the strict rule, so it leaves no
// address anyone could have been written to unreachable.
describe("the send gate uses the shared address rule", () => {
  it("refuses a dotless address", () => {
    expect(normaliseRecipients(["a@b", "chair@localhost"])).toEqual([]);
    expect(normaliseRecipients(["a@b.c"])).toEqual(["a@b.c"]);
  });

  it("agrees with the rule the forms and the test-send picker ask", () => {
    for (const addr of ["a@b", "chair@localhost", "nope", "two@signs@bad", "a@b.c", "person@example.org"]) {
      expect(normaliseRecipients([addr]).length === 1).toBe(isEmailAddress(addr));
      expect(isTestEmail(addr)).toBe(isEmailAddress(addr));
    }
  });

  // Structural, because the risk is a hand-copied literal rather than a bad
  // rule: the rule holds only while there is one copy of it.
  it("holds no address regex of its own", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/services/email.ts", import.meta.url)), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\[\^@\\s\]/);
    expect(code).toContain('from "../lib/email-address.js"');
  });
});

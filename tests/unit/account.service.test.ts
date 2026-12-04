import { describe, expect, it } from "vitest";

import { changeOwnPassword, getAccountSummary, MIN_PASSWORD_LENGTH, validateNewPassword } from "../../src/services/account.js";

// Self-service authz: the actor must be signed in as the member. The guard and
// the password-policy check both short-circuit before any DB access, so these
// pin that contract without a database (the same approach as the members tests).
describe("account self-service — guards (no DB reached)", () => {
  it("rejects a signed-out actor", async () => {
    await expect(changeOwnPassword(null, "whatever", "longenough123")).resolves.toBe("unauthenticated");
  });

  it("rejects a stub actor with no member id", async () => {
    await expect(changeOwnPassword({ role: "member" }, "whatever", "longenough123")).resolves.toBe("unauthenticated");
  });

  it("rejects a weak new password before touching the credential", async () => {
    await expect(changeOwnPassword({ id: "m1", role: "member" }, "current", "short")).resolves.toBe("weak");
  });

  it("returns null for the account summary of a signed-out actor", async () => {
    await expect(getAccountSummary(null)).resolves.toBeNull();
    await expect(getAccountSummary({ role: "member" })).resolves.toBeNull();
  });
});

describe("validateNewPassword", () => {
  it("accepts a password at or above the minimum length", () => {
    expect(validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH))).toBe(true);
    expect(validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH + 5))).toBe(true);
  });

  it("rejects a too-short password", () => {
    expect(validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH - 1))).toBe(false);
  });

  it("rejects a non-string", () => {
    expect(validateNewPassword(undefined)).toBe(false);
    expect(validateNewPassword(12345678)).toBe(false);
  });
});

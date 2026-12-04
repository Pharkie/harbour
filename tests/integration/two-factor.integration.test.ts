import * as OTPAuth from "otpauth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// TOTP two-factor: enrol → confirm → verify (code + backup code) → disable, plus
// the login challenge handoff and the superadmin reset gate. Real codes are
// generated from the enrolment secret so the verify path is exercised end to end.
describe.skipIf(!hasDb)("two-factor (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let tf: typeof import("../../src/services/two-factor.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const user = { id: "00000000-0000-0000-0000-0000000000a1", role: "member" as const };
  const code = (secret: string) =>
    new OTPAuth.TOTP({ issuer: "x", label: "x", algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate();

  beforeAll(async () => {
    db = await getTestDb();
    tf = await import("../../src/services/two-factor.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: user.id, email: "alan@example.com", firstName: "Tara", lastName: "K" });
  });

  it("enrols, confirms with a real code, and verifies codes + backup codes", async () => {
    const { secret, uri, qrSvg } = await tf.startEnrolment(user);
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    expect(qrSvg).toContain("<svg");
    expect(await tf.isTwoFactorEnabled(user.id)).toBe(false); // pending until confirmed
    expect(await tf.twoFactorStatus(user)).toEqual({ enabled: false, pending: true });

    await expect(tf.confirmEnrolment(user, "000000")).rejects.toMatchObject({ code: "invalid" });

    const { backupCodes } = await tf.confirmEnrolment(user, code(secret));
    expect(backupCodes).toHaveLength(10);
    expect(await tf.isTwoFactorEnabled(user.id)).toBe(true);

    expect(await tf.verifyForMember(user.id, code(secret))).toBe(true); // a fresh TOTP
    expect(await tf.verifyForMember(user.id, "000000")).toBe(false);

    // Backup code is single-use.
    expect(await tf.verifyForMember(user.id, backupCodes[0]!)).toBe(true);
    expect(await tf.verifyForMember(user.id, backupCodes[0]!)).toBe(false);
    expect(await tf.verifyForMember(user.id, backupCodes[1]!.toUpperCase())).toBe(true); // case-insensitive

    // Regenerate invalidates the old set.
    const { backupCodes: fresh } = await tf.regenerateBackupCodes(user);
    expect(await tf.verifyForMember(user.id, backupCodes[2]!)).toBe(false); // old set gone
    expect(await tf.verifyForMember(user.id, fresh[0]!)).toBe(true);
  });

  it("disable needs a valid code, then turns 2FA off", async () => {
    const { secret } = await tf.startEnrolment(user);
    await tf.confirmEnrolment(user, code(secret));
    await expect(tf.disableTwoFactor(user, "000000")).rejects.toMatchObject({ code: "invalid" });
    await tf.disableTwoFactor(user, code(secret));
    expect(await tf.isTwoFactorEnabled(user.id)).toBe(false);
  });

  it("login challenge validates (peek), and clears on success", async () => {
    const token = await tf.createLoginChallenge(user.id);
    expect(await tf.peekLoginChallenge(token)).toBe(user.id); // peek doesn't consume
    expect(await tf.peekLoginChallenge(token)).toBe(user.id); // still valid (retry window)
    expect(await tf.peekLoginChallenge("nonsense")).toBeNull();
    await tf.clearLoginChallenge(token);
    expect(await tf.peekLoginChallenge(token)).toBeNull(); // cleared on success
  });

  it("admin reset is superadmin-only", async () => {
    const { secret } = await tf.startEnrolment(user);
    await tf.confirmEnrolment(user, code(secret));
    await expect(tf.adminResetTwoFactor({ id: "00000000-0000-0000-0000-0000000000b2", role: "events_admin" }, user.id)).rejects.toMatchObject({ code: "forbidden" });
    await tf.adminResetTwoFactor({ id: "00000000-0000-0000-0000-0000000000c3", role: "superadmin" }, user.id);
    expect(await tf.isTwoFactorEnabled(user.id)).toBe(false);
  });

  // 🛑 An authenticator code is taken once (`useCode`, which sign-in and every
  // step-up share). A code is accepted one step either side of the clock, so
  // these pin the clock at a step's edges: a code used in the last moment of
  // its step, or late in the next, is still the same code and is refused.
  describe("a code is taken once, at the step boundary", () => {
    const STEP = 30_000;
    const S = 59_000_000; // a step number, as a fixed time: S * STEP ms
    const at = (step: number, ms: number) => step * STEP + ms;
    const codeAt = (secret: string, ms: number) =>
      new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: ms });
    let secret: string;
    const useAt = async (ms: number, c: string) => {
      vi.setSystemTime(ms);
      return tf.useCode(user.id, c);
    };

    beforeEach(async () => {
      ({ secret } = await tf.startEnrolment(user));
      await tf.confirmEnrolment(user, code(secret));
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => vi.useRealTimers());

    it("used in the last moment of its step, it is refused in the next step and the one after", async () => {
      const c = codeAt(secret, at(S, 0));
      expect(await useAt(at(S, STEP - 1), c)).toBe("ok");
      expect(await useAt(at(S + 1, 0), c)).toBe("reused");
      expect(await useAt(at(S + 1, STEP - 1), c)).toBe("reused");
      expect(await useAt(at(S + 2, 0), c)).toBe("wrong"); // out of the window altogether
    });

    it("used late, in the step after its own, it is refused again there, and the new step's code is still taken", async () => {
      const c = codeAt(secret, at(S, 0));
      expect(await useAt(at(S + 1, 0), c)).toBe("ok");
      expect(await useAt(at(S + 1, 1), c)).toBe("reused");
      expect(await useAt(at(S + 1, 2), codeAt(secret, at(S + 1, 0)))).toBe("ok");
    });

    it("used early, from a phone a step ahead, it is refused when its own step comes round, and so is the older code", async () => {
      const ahead = codeAt(secret, at(S + 1, 0));
      expect(await useAt(at(S, STEP - 1), ahead)).toBe("ok");
      expect(await useAt(at(S + 1, 0), ahead)).toBe("reused");
      expect(await useAt(at(S + 1, 1), codeAt(secret, at(S, 0)))).toBe("reused");
    });

    it("a step-up refuses a code already used at sign-in, across the boundary", async () => {
      const c = codeAt(secret, at(S, 0));
      expect(await useAt(at(S, STEP - 1), c)).toBe("ok");
      vi.setSystemTime(at(S + 1, 0));
      await expect(tf.verifyStepUp(user, c, { ip: "192.0.2.1", purpose: "api_key_roll" })).rejects.toMatchObject({ code: "invalid", message: tf.CODE_REUSED });
    });
  });
});

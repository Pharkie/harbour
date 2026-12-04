// Set the key BEFORE the service module loads (it reads TWO_FACTOR_KEY once at
// import time), so this file exercises the encrypted-at-rest path. The service is
// dynamically imported in beforeAll, after this assignment.
process.env.TWO_FACTOR_KEY = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join("");

import { eq } from "drizzle-orm";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("two-factor secret encryption at rest", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let tf: typeof import("../../src/services/two-factor.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const user = { id: "00000000-0000-0000-0000-0000000000d4", role: "member" as const };
  const code = (secret: string) => new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate();

  beforeAll(async () => {
    db = await getTestDb();
    tf = await import("../../src/services/two-factor.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: user.id, email: "enc@example.com", firstName: "E", lastName: "K" });
  });

  it("stores the secret encrypted (not the base32) yet still verifies codes", async () => {
    const { secret } = await tf.startEnrolment(user);
    const [row] = await db.select({ s: schema.memberTwoFactor.secret }).from(schema.memberTwoFactor).where(eq(schema.memberTwoFactor.memberId, user.id));
    expect(row!.s).toMatch(/^enc:v1:/); // ciphertext at rest
    expect(row!.s).not.toContain(secret); // the base32 secret is NOT in the DB

    await tf.confirmEnrolment(user, code(secret));
    expect(await tf.verifyForMember(user.id, code(secret))).toBe(true); // decrypt → verify works
  });
});

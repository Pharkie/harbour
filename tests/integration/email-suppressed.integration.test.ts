import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * An address on the do-not-email list is sent nothing, whatever the route.
 * Nothing reaches SES: the keys are strings and `globalThis.fetch` records.
 */

// 🛑 SET BEFORE THE SERVICES ARE IMPORTED: services/ses.ts reads the AWS keys
// and the kill switch once, at module load.
const ALLOWED = "allowed.anyway@example.org";
const ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_REGION: "eu-west-2",
  EMAIL_SENDING_ENABLED: "true",
  EMAIL_ONLY_TO: "",
  EMAIL_REDIRECT_TO: "",
  EMAIL_DESPITE_SUPPRESSION: createHash("sha256").update(ALLOWED).digest("hex"),
} as const;

describe.skipIf(!hasDb)("the do-not-email list (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let email: typeof import("../../src/services/email.js");
  let reset: typeof import("../../src/services/password-reset.js");

  const before: Record<string, string | undefined> = {};
  let realFetch: typeof globalThis.fetch;
  let sent: string[][] = [];

  const admin = { id: "00000000-0000-0000-0000-00000000f601", role: "superadmin" as const, roles: ["superadmin" as const] };
  const BOUNCING = "bella.byrne@example.org";
  const bouncingId = "00000000-0000-0000-0000-00000000f602";
  const allowedId = "00000000-0000-0000-0000-00000000f603";

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      before[k] = process.env[k];
      process.env[k] = v;
    }
    realFetch = globalThis.fetch;
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    email = await import("../../src/services/email.js");
    reset = await import("../../src/services/password-reset.js");
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(ENV)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sent = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("amazonaws.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      const raw = typeof input !== "string" && !(input instanceof URL) ? await input.text() : String(init?.body ?? "");
      sent.push((JSON.parse(raw) as { Destination: { ToAddresses: string[] } }).Destination.ToAddresses);
      return new Response(JSON.stringify({ MessageId: "m-1" }), { status: 200 });
    }) as typeof fetch;
    await db.insert(schema.members).values([
      { id: bouncingId, email: BOUNCING, fullName: "Bella Byrne", firstName: "Bella", lastName: "Byrne" },
      { id: allowedId, email: ALLOWED, fullName: "Ada Allen", firstName: "Ada", lastName: "Allen" },
    ]);
    await db.insert(schema.emailSuppressions).values([
      { email: BOUNCING, reason: "bounce" },
      { email: ALLOWED, reason: "bounce" },
    ]);
  });

  it("refuses sendEmail, however the address is typed", async () => {
    const res = await email.sendEmail({ to: " Bella.Byrne@Example.org ", subject: "Hello", text: "Hello" });
    expect(res).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("drops only the listed address from a message to several", async () => {
    await email.sendEmail({ to: [BOUNCING, "other@example.org"], subject: "Hello", text: "Hello" });
    expect(sent).toEqual([["other@example.org"]]);
  });

  it("sends no password reset, and answers the request as it does any other", async () => {
    await expect(reset.requestPasswordReset(BOUNCING, { baseUrl: "https://harbour.test" })).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("tells staff why their sign-in link did not go", async () => {
    const out = await reset.issueAdminResetLink(admin, bouncingId, { baseUrl: "https://harbour.test", route: "send" });
    expect(out).toMatchObject({ emailed: false, suppressed: "bounce" });
    expect(sent).toEqual([]);
  });

  it("still writes to an address the deployment names", async () => {
    await reset.requestPasswordReset(ALLOWED, { baseUrl: "https://harbour.test" });
    // requestPasswordReset needs no password on file: the link is offered to any member.
    expect(sent).toEqual([[ALLOWED]]);
  });
});

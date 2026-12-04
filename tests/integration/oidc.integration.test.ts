import { createHash, createPublicKey, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// The middleware, run as a plain function for the userinfo test.
vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const hasDb = await testDbAvailable();

// Harbour's OIDC provider end to end at the service layer: authorize-request
// validation, code mint → redeem (single-use, expiry, client auth, redirect
// binding, PKCE), id_token signature against the published JWKS, userinfo, and
// the staff-only gate. Security-critical — every failure path is pinned.
describe.skipIf(!hasDb)("oidc provider (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/oidc.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const CLIENT_ID = "outline";
  const CLIENT_SECRET = "test-client-secret";
  const REDIRECT_URI = "https://docs.example.org/auth/oidc.callback";

  let staffId: string;
  let memberId: string;

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.OIDC_CLIENT_ID = CLIENT_ID;
    process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
    process.env.OIDC_REDIRECT_URI = REDIRECT_URI;
    process.env.OIDC_ISSUER = "https://harbour.example.org";
    process.env.OIDC_JWT_PRIVATE_KEY = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }) as string).toString("base64");

    db = await getTestDb();
    svc = await import("../../src/services/oidc.js");
    schema = await import("../../src/db/schema/index.js");
    svc.resetOidcConfigForTests();
  });

  afterAll(async () => {
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_CLIENT_SECRET;
    delete process.env.OIDC_REDIRECT_URI;
    delete process.env.OIDC_ISSUER;
    delete process.env.OIDC_JWT_PRIVATE_KEY;
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    const [staff] = await db
      .insert(schema.members)
      .values({ email: "staff@example.org", firstName: "Sam", lastName: "Staff" })
      .returning({ id: schema.members.id });
    await grantRoles(staff!.id, ["superadmin"]);
    const [plain] = await db
      .insert(schema.members)
      .values({ email: "plain@example.org", firstName: "Pat", lastName: "Member" })
      .returning({ id: schema.members.id });
    staffId = staff!.id;
    memberId = plain!.id;
  });

  const goodRedeem = (code: string, overrides: Partial<Parameters<typeof svc.redeemCode>[0]> = {}) =>
    svc.redeemCode({ code, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI, codeVerifier: null, ...overrides });

  it("serves userinfo through the middleware: an OIDC bearer is not an API key", async () => {
    const code = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: null });
    const result = await goodRedeem(code);
    if (!result.ok) throw new Error("redeem failed");
    const { onRequest } = (await import("../../src/middleware.js")) as unknown as {
      onRequest: (context: unknown, next: () => Promise<Response>) => Promise<Response>;
    };
    const { GET } = await import("../../src/pages/api/oidc/userinfo.js");
    const url = new URL("http://localhost/api/oidc/userinfo");
    const request = new Request(url, { headers: { authorization: `Bearer ${result.accessToken}` } });
    const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
    const res = await onRequest({ request, url, cookies, locals: {} }, () => (GET as (c: unknown) => Promise<Response>)({ request, url, locals: {} }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sub: staffId, email: "staff@example.org" });
  });

  it("validates authorize requests: unknown client and redirect are hard errors, protocol issues redirect", () => {
    const base = { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, responseType: "code", scope: "openid profile email" };
    expect(svc.validateAuthorize(base)).toEqual({ ok: true });
    expect(svc.validateAuthorize({ ...base, clientId: "evil" })).toHaveProperty("hard");
    expect(svc.validateAuthorize({ ...base, redirectUri: "https://evil.example/cb" })).toHaveProperty("hard");
    expect(svc.validateAuthorize({ ...base, responseType: "token" })).toHaveProperty("redirectError", "unsupported_response_type");
    expect(svc.validateAuthorize({ ...base, scope: "profile" })).toHaveProperty("redirectError", "invalid_scope");
  });

  it("redeems a code once, with a verifiable RS256 id_token and working userinfo", async () => {
    const code = await svc.createAuthCode(staffId, { nonce: "n-123", codeChallenge: null });
    const result = await goodRedeem(code);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // id_token signature verifies against the published JWKS, claims are right.
    const [h, p, sig] = result.idToken.split(".");
    // `JsonWebKey` is the global one (lib.dom), not a `node:crypto` export —
    // @types/node dropped the re-export in v26. Same shape either way.
    const jwk = (svc.jwksDocument() as { keys: (JsonWebKey & { kid: string })[] }).keys[0]!;
    const verified = createVerify("RSA-SHA256")
      .update(`${h}.${p}`)
      .verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(sig!, "base64url"));
    expect(verified).toBe(true);
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims).toMatchObject({
      iss: "https://harbour.example.org",
      aud: CLIENT_ID,
      sub: staffId,
      nonce: "n-123",
      email: "staff@example.org",
      name: "Sam Staff",
    });
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toMatchObject({ alg: "RS256", kid: jwk.kid });

    // userinfo works with the access token…
    expect(await svc.userinfoFor(result.accessToken)).toMatchObject({ sub: staffId, email: "staff@example.org" });
    // …and the code is single-use.
    expect(await goodRedeem(code)).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  it("rejects a bad client secret, wrong redirect_uri, and unknown/expired codes", async () => {
    const code = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: null });
    expect(await goodRedeem(code, { clientSecret: "wrong" })).toMatchObject({ ok: false, error: "invalid_client" });
    expect(await goodRedeem(code, { redirectUri: "https://evil.example/cb" })).toMatchObject({ ok: false, error: "invalid_grant" });
    expect(await goodRedeem(randomBytes(32).toString("base64url"))).toMatchObject({ ok: false, error: "invalid_grant" });

    const expired = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: null });
    await db.update(schema.oauthCodes).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await goodRedeem(expired)).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  it("enforces PKCE S256 when a challenge was bound to the code", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const code = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: challenge });
    expect(await goodRedeem(code, { codeVerifier: "not-the-verifier" })).toMatchObject({ ok: false, error: "invalid_grant" });
    const code2 = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: challenge });
    expect(await goodRedeem(code2, { codeVerifier: verifier })).toMatchObject({ ok: true });
  });

  it("refuses tokens for members outside the staff gate", async () => {
    expect(svc.canUseOidc({ role: "member" })).toBe(false);
    const code = await svc.createAuthCode(memberId, { nonce: null, codeChallenge: null });
    expect(await goodRedeem(code)).toMatchObject({ ok: false, error: "invalid_grant" });
  });

  it("rejects expired access tokens at userinfo", async () => {
    const code = await svc.createAuthCode(staffId, { nonce: null, codeChallenge: null });
    const result = await goodRedeem(code);
    if (!result.ok) throw new Error("redeem failed");
    await db.update(schema.oauthTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await svc.userinfoFor(result.accessToken)).toBeNull();
    expect(await svc.userinfoFor("no-such-token")).toBeNull();
  });

  it("publishes a coherent discovery document", () => {
    expect(svc.discoveryDocument()).toMatchObject({
      issuer: "https://harbour.example.org",
      authorization_endpoint: "https://harbour.example.org/api/oidc/authorize",
      token_endpoint: "https://harbour.example.org/api/oidc/token",
      userinfo_endpoint: "https://harbour.example.org/api/oidc/userinfo",
      jwks_uri: "https://harbour.example.org/api/oidc/jwks",
      code_challenge_methods_supported: ["S256"],
    });
  });
});

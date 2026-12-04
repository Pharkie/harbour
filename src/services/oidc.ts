import { createHash, createPrivateKey, createPublicKey, createSign, randomBytes, type KeyObject } from "node:crypto";

import { and, eq, lt } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, oauthCodes, oauthTokens } from "../db/schema/index.js";
import { env } from "../lib/env.js";
import type { Who } from "../lib/capabilities.js";
import { isStaff } from "./authz.js";
import { secretsMatch } from "./secrets-match.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import { nameOf } from "../lib/member-name.js";
import { ORG_ADMIN_HOST } from "../lib/org.js";

// Harbour as OIDC provider: signs staff into satellite tools with their Harbour
// account (first client: the Outline knowledge base at docs.*). Deliberately
// minimal — authorization-code flow with optional PKCE (S256), one statically
// configured confidential client, RS256 id_tokens — because the client list is
// ours, not the open internet. Dormant until the OIDC_* env vars are set,
// following the Stripe/SES pattern.
//
// Secret handling mirrors sessions: codes and access tokens are random values
// whose SHA-256 hash is the DB key, so a DB leak yields nothing redeemable; the
// client secret is compared timing-safely via digest.

const CODE_TTL_MS = 60_000; // authorize → token round-trip allowance
const TOKEN_TTL_S = 3600; // access + id token lifetime

// ── Configuration (all-or-nothing; dormant when unset) ─────────────────────

type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  privateKey: KeyObject;
  publicJwk: JsonWebKey & { kid: string };
};

let cached: OidcConfig | null | undefined;

export function oidcConfig(): OidcConfig | null {
  if (cached !== undefined) return cached;
  const clientId = env("OIDC_CLIENT_ID");
  const clientSecret = env("OIDC_CLIENT_SECRET");
  const redirectUri = env("OIDC_REDIRECT_URI");
  const keyB64 = env("OIDC_JWT_PRIVATE_KEY");
  if (!clientId || !clientSecret || !redirectUri || !keyB64) return (cached = null);
  const privateKey = createPrivateKey(Buffer.from(keyB64, "base64").toString("utf8"));
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as JsonWebKey;
  // kid derived from the key material so a rotation changes it automatically.
  const kid = createHash("sha256").update(String(jwk.n)).digest("base64url").slice(0, 8);
  cached = {
    issuer: env("OIDC_ISSUER") ?? `https://${ORG_ADMIN_HOST}`,
    clientId,
    clientSecret,
    redirectUri,
    privateKey,
    publicJwk: { ...jwk, kid, use: "sig", alg: "RS256" },
  };
  return cached;
}

/** Test seam: clear the memoized config after mutating OIDC_* env vars. */
export function resetOidcConfigForTests(): void {
  cached = undefined;
}

export const isOidcConfigured = (): boolean => oidcConfig() !== null;

/** Who may sign in to satellite tools at all: staff roles, the Committee
 *  overview included (the Chair reads the documentation in Outline).
 *  (Committee members without an admin role will join via the planned
 *  `onCommittee` flag.) */
export const canUseOidc = (who: Who): boolean => isStaff(who);

const sha256 = (v: string): string => createHash("sha256").update(v).digest("hex");


// ── Authorize ──────────────────────────────────────────────────────────────

export type AuthorizeParams = {
  clientId: string | null;
  redirectUri: string | null;
  responseType: string | null;
  scope: string | null;
};

/** Validate an authorize request. Client/redirect problems are hard 400s (never
 *  redirect to an unvalidated URI); protocol problems redirect back with a
 *  standard error code once the redirect_uri is known-good. */
export function validateAuthorize(p: AuthorizeParams): { ok: true } | { ok: false; hard: string } | { ok: false; redirectError: string } {
  const cfg = oidcConfig();
  if (!cfg) return { ok: false, hard: "OIDC is not configured" };
  if (p.clientId !== cfg.clientId) return { ok: false, hard: "Unknown client" };
  if (p.redirectUri !== cfg.redirectUri) return { ok: false, hard: "Unregistered redirect_uri" };
  if (p.responseType !== "code") return { ok: false, redirectError: "unsupported_response_type" };
  if (!(p.scope ?? "").split(/\s+/).includes("openid")) return { ok: false, redirectError: "invalid_scope" };
  return { ok: true };
}

export async function createAuthCode(
  memberId: string,
  opts: { nonce: string | null; codeChallenge: string | null },
): Promise<string> {
  const cfg = oidcConfig();
  if (!cfg) throw new Error("OIDC not configured");
  const code = randomBytes(32).toString("base64url");
  // Opportunistic sweep — expired rows are worthless, keep the table tiny.
  await db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, new Date()));
  await db.insert(oauthCodes).values({
    id: sha256(code),
    memberId,
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    nonce: opts.nonce,
    codeChallenge: opts.codeChallenge,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return code;
}

// ── Token ──────────────────────────────────────────────────────────────────

const b64url = (v: Buffer | string): string => Buffer.from(v).toString("base64url");

function signIdToken(cfg: OidcConfig, claims: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: cfg.publicJwk.kid }));
  const payload = b64url(JSON.stringify(claims));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(cfg.privateKey);
  return `${header}.${payload}.${signature.toString("base64url")}`;
}

export type RedeemResult =
  | { ok: true; accessToken: string; idToken: string; expiresIn: number }
  | { ok: false; error: "invalid_client" | "invalid_grant" | "invalid_request" };

/** Redeem an authorization code: client auth → single-use lookup → PKCE →
 *  member load → tokens. Every failure path deletes nothing except the code
 *  itself (once looked up), so a guessed code can't be probed repeatedly. */
export async function redeemCode(p: {
  code: string | null;
  clientId: string | null;
  clientSecret: string | null;
  redirectUri: string | null;
  codeVerifier: string | null;
}): Promise<RedeemResult> {
  const cfg = oidcConfig();
  if (!cfg) return { ok: false, error: "invalid_request" };
  if (p.clientId !== cfg.clientId || !p.clientSecret || !secretsMatch(p.clientSecret, cfg.clientSecret)) {
    return { ok: false, error: "invalid_client" };
  }
  if (!p.code) return { ok: false, error: "invalid_request" };

  // Single use: claim the row by deleting it — a second redeem finds nothing.
  const [row] = await db.delete(oauthCodes).where(eq(oauthCodes.id, sha256(p.code))).returning();
  if (!row || row.expiresAt < new Date()) return { ok: false, error: "invalid_grant" };
  if (row.redirectUri !== p.redirectUri) return { ok: false, error: "invalid_grant" };
  if (row.codeChallenge) {
    if (!p.codeVerifier) return { ok: false, error: "invalid_grant" };
    const computed = createHash("sha256").update(p.codeVerifier).digest("base64url");
    if (!secretsMatch(computed, row.codeChallenge)) return { ok: false, error: "invalid_grant" };
  }

  const [member] = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email, held: heldRoles })
    .from(members)
    .where(eq(members.id, row.memberId));
  if (!member || !canUseOidc(rolesFrom(member.held))) return { ok: false, error: "invalid_grant" };

  const accessToken = randomBytes(32).toString("base64url");
  await db.delete(oauthTokens).where(lt(oauthTokens.expiresAt, new Date()));
  await db.insert(oauthTokens).values({
    id: sha256(accessToken),
    memberId: member.id,
    clientId: cfg.clientId,
    expiresAt: new Date(Date.now() + TOKEN_TTL_S * 1000),
  });

  const now = Math.floor(Date.now() / 1000);
  const idToken = signIdToken(cfg, {
    iss: cfg.issuer,
    aud: cfg.clientId,
    sub: member.id,
    iat: now,
    exp: now + TOKEN_TTL_S,
    ...(row.nonce ? { nonce: row.nonce } : {}),
    ...memberClaims(member),
  });
  return { ok: true, accessToken, idToken, expiresIn: TOKEN_TTL_S };
}

// ── Userinfo ───────────────────────────────────────────────────────────────

const memberClaims = (m: { id: string; fullName: string | null; firstName: string; lastName: string; email: string }) => ({
  email: m.email,
  email_verified: true,
  name: nameOf(m),
  given_name: m.firstName,
  family_name: m.lastName,
  preferred_username: m.email,
});

export async function userinfoFor(bearerToken: string): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({
      expiresAt: oauthTokens.expiresAt,
      id: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
    })
    .from(oauthTokens)
    .innerJoin(members, eq(members.id, oauthTokens.memberId))
    .where(and(eq(oauthTokens.id, sha256(bearerToken))));
  if (!row || row.expiresAt < new Date()) return null;
  return { sub: row.id, ...memberClaims(row) };
}

// ── Discovery ──────────────────────────────────────────────────────────────

export function discoveryDocument(): Record<string, unknown> | null {
  const cfg = oidcConfig();
  if (!cfg) return null;
  return {
    issuer: cfg.issuer,
    authorization_endpoint: `${cfg.issuer}/api/oidc/authorize`,
    token_endpoint: `${cfg.issuer}/api/oidc/token`,
    userinfo_endpoint: `${cfg.issuer}/api/oidc/userinfo`,
    jwks_uri: `${cfg.issuer}/api/oidc/jwks`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: ["openid", "profile", "email"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    claims_supported: ["sub", "email", "email_verified", "name", "given_name", "family_name", "preferred_username"],
  };
}

export function jwksDocument(): Record<string, unknown> | null {
  const cfg = oidcConfig();
  if (!cfg) return null;
  return { keys: [cfg.publicJwk] };
}

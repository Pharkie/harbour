import type { APIRoute } from "astro";

import { canUseOidc, createAuthCode, isOidcConfigured, validateAuthorize } from "../../../services/oidc.js";

// OIDC authorize endpoint. A signed-in, permitted member bounces straight back
// to the client with a code (zero-prompt SSO off the Harbour session); anyone
// else gets the normal Harbour sign-in first, then lands back here via ?next.
// Client/redirect_uri problems are hard 400s — never redirect to an
// unvalidated URI; protocol problems redirect back with a standard error.
export const prerender = false;

export const GET: APIRoute = async ({ url, locals, redirect }) => {
  if (!isOidcConfigured()) return new Response("Not found", { status: 404 });

  const q = url.searchParams;
  const verdict = validateAuthorize({
    clientId: q.get("client_id"),
    redirectUri: q.get("redirect_uri"),
    responseType: q.get("response_type"),
    scope: q.get("scope"),
  });
  if (!verdict.ok && "hard" in verdict) return new Response(verdict.hard, { status: 400 });

  const back = new URL(q.get("redirect_uri")!);
  const state = q.get("state");
  if (state) back.searchParams.set("state", state);

  if (!verdict.ok) {
    back.searchParams.set("error", verdict.redirectError);
    return redirect(back.toString(), 303);
  }

  // PKCE is optional (confidential client), but if offered it must be S256.
  const challengeMethod = q.get("code_challenge_method");
  const codeChallenge = q.get("code_challenge");
  if (codeChallenge && challengeMethod !== "S256") {
    back.searchParams.set("error", "invalid_request");
    return redirect(back.toString(), 303);
  }

  const member = locals.member;
  if (!member) {
    const next = url.pathname + url.search;
    return redirect(`/sign-in?next=${encodeURIComponent(next)}`, 303);
  }
  if (!canUseOidc(member)) {
    return new Response("Your account does not have access to this tool. Ask a Harbour superadmin if you think it should.", { status: 403 });
  }

  const code = await createAuthCode(member.id, { nonce: q.get("nonce"), codeChallenge });
  back.searchParams.set("code", code);
  return redirect(back.toString(), 303);
};

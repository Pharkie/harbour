import { isEmailCategory } from "../lib/email-prefs.js";
import { recordUnsubscribe } from "./campaigns-tracking.js";
import { optOutCategory } from "./email-prefs.js";
import { verifyUnsubscribe } from "./unsubscribe.js";

// A press of an email's unsubscribe link: the footer's (a GET of the page) and
// the mail app's own button (a POST to the same address), so the two cannot do
// different things. The link is `?m=<id>&t=<token>`, with `&c=<category>` for
// one category; without it, all marketing.

export type UnsubscribePress = { ok: boolean; name?: string; category: string | null };

export async function pressUnsubscribeLink(params: URLSearchParams): Promise<UnsubscribePress> {
  const m = params.get("m") ?? "";
  const t = params.get("t") ?? "";
  const c = params.get("c") ?? "";
  if (m && t) {
    if (c && isEmailCategory(c) && verifyUnsubscribe(m, t, c)) {
      const r = await optOutCategory(m, c, { pressed: true });
      return { ...r, category: r.ok ? c : null };
    }
    if (!c && verifyUnsubscribe(m, t)) return { ...(await recordUnsubscribe(m)), category: null };
  }
  return { ok: false, category: null };
}

/** The POST's answer: the same whatever the link, so it says nothing about who
 *  is on the books. A failure to record the press throws, so the provider is
 *  never told a no was taken when it was not. */
export async function answerOneClick(params: URLSearchParams): Promise<Response> {
  await pressUnsubscribeLink(params);
  return new Response("OK", { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

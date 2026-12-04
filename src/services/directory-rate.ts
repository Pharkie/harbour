import { timingSafeEqual } from "node:crypto";

import { env } from "../lib/env.js";
import { isCloudflareAddress } from "../lib/cloudflare-ips.js";
import { consume, peerAddress } from "./rate-limit.js";

// 🛑 A BULK COPY OF FIND A THERAPIST IS SLOW. Per visitor (per IP, from
// `clientIp` in services/rate-limit.ts, the one place the client address is
// read), an hour's window:
//
//   profile pages  20 an hour.
//   photos         250 an hour: just above ONE full scroll of the list, which
//                  is one photo per listed member with a photo (about 180 on
//                  the beta, 19 Oct). A single pass through the whole list must
//                  never be cut off; photos are cached for an hour, so moving
//                  between filters does not ask again.
//
// The list page and the sitemap are not limited. Signed-in staff are never
// limited (the caller passes `isStaff(actor) || isVerifiedCrawler(...)`), and
// neither is a crawler Cloudflare has verified, or Googlebot and Bingbot would
// meet a 429 on their first pass over the profiles. Like every limit here it
// fails open on database trouble.

export const DIRECTORY_LIMITS = {
  profile: { perHour: 20 },
  photo: { perHour: 250 },
} as const;

export const VERIFIED_BOT_HEADER = "x-sea-verified-bot";

/**
 * 🛑 A crawler Cloudflare has verified (`cf.verified_bot_category`: search
 * engines, AI search, AI assistants and link previews, checked by Cloudflare
 * against their published addresses, which Harbour cannot do; web archives and
 * other bots are not in it). A zone Transform Rule (scripts/lib/cloudflare-proxy.ts)
 * sets `X-SEA-Verified-Bot` to the secret VERIFIED_BOT_TOKEN on exactly those
 * requests. Trusted only when BOTH hold: the request came from a Cloudflare
 * address (anybody can send the header straight to the box) AND the header is
 * the secret (anybody can send it through Cloudflare from their own zone).
 * With VERIFIED_BOT_TOKEN unset nothing is exempt.
 */
export function isVerifiedCrawler(request: Request, fallbackPeer?: string): boolean {
  const token = env("VERIFIED_BOT_TOKEN");
  const sent = request.headers.get(VERIFIED_BOT_HEADER);
  const peer = peerAddress(request, fallbackPeer);
  if (!token || !sent || !peer || !isCloudflareAddress(peer)) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function allowDirectoryHit(kind: keyof typeof DIRECTORY_LIMITS, ip: string, exempt: boolean): Promise<boolean> {
  if (exempt) return true;
  return consume(`directory-${kind}:${ip}`, DIRECTORY_LIMITS[kind].perHour, 60 * 60);
}

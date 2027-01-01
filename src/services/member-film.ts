import { ONBOARDING_FILM } from "../lib/org.js";
import { streamObject } from "./storage.js";

/**
 * The member film (the short tour on "Setup complete", StepDone.astro) and its
 * poster, kept in the uploads store under `media/`, not in git: a film is
 * content, and a repo keeps every version of a 9 MB file for ever.
 *
 * 🛑 Signed in only, whatever the site mode: the film shows the brand mark,
 * which nobody sees signed out before launch (lib/site-offline.ts
 * `GATED_BRAND_FILES`). The page that plays it is behind a sign-in anyway.
 *
 * The names carry the film's round, so a new cut is a new address and no
 * browser or cache holds the old one under it. Answers byte ranges, which
 * Safari needs before it plays a video at all and every browser uses to seek.
 *
 * 🛑 Every refusal is `no-store`: once the apex is proxied, Cloudflare caches
 * a 404 for a path ending .mp4 or .jpg, and a signed-out 404 cached would be
 * served to the members after them.
 */
const FILES: ReadonlyMap<string, string> = new Map(ONBOARDING_FILM ? [
  [ONBOARDING_FILM.file, "video/mp4"],
  [ONBOARDING_FILM.poster, "image/jpeg"],
] : []);

/** A refusal no cache keeps. */
export const memberFilmRefusal = (status: 404 | 416, headers: Record<string, string> = {}): Response =>
  new Response(status === 404 ? "Not found" : null, { status, headers: { ...headers, "cache-control": "no-store" } });

export async function memberFilmResponse(file: string, range: string | null): Promise<Response> {
  const type = FILES.get(file);
  if (!type) return memberFilmRefusal(404);
  // "bytes=a-b", "bytes=a-" or the last n bytes, "bytes=-n"; a reversed "bytes=5-2" is not a range, so it is ignored
  const [, a = "", b = ""] = /^bytes=(\d*)-(\d*)$/.exec(range?.trim() ?? "") ?? [];
  const ranged = (a !== "" || b !== "") && !(a !== "" && b !== "" && Number(a) > Number(b));
  let [from, to] = [0, 0];
  const stored = await streamObject(`media/${file}`, (size) => {
    from = !ranged ? 0 : a === "" ? Math.max(0, size - Number(b)) : Number(a);
    to = !ranged || a === "" || b === "" ? size : Math.min(Number(b) + 1, size);
    return from < to ? [from, to] : [0, 0];
  });
  if (!stored) return memberFilmRefusal(404);
  if (ranged && from >= to) return memberFilmRefusal(416, { "content-range": `bytes */${stored.size}` });
  return new Response(stored.body, {
    status: ranged ? 206 : 200,
    headers: {
      "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=86400", "content-length": String(to - from),
      ...(ranged ? { "content-range": `bytes ${from}-${to - 1}/${stored.size}` } : {}),
    },
  });
}

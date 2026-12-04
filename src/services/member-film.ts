import { getObject } from "./storage.js";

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
 * The file is read once per process and kept.
 *
 * 🛑 Every refusal is `no-store`: once the apex is proxied, Cloudflare caches
 * a 404 for a path ending .mp4 or .jpg, and a signed-out 404 cached would be
 * served to the members after them.
 */
export const MEMBER_FILM = "member-intro-r2.mp4";
export const MEMBER_FILM_POSTER = "member-intro-r2-poster.jpg";
/** Its length, for the player's accessible name. */
export const MEMBER_FILM_SECONDS = 62;

const FILES: ReadonlyMap<string, string> = new Map([
  [MEMBER_FILM, "video/mp4"],
  [MEMBER_FILM_POSTER, "image/jpeg"],
]);

const held = new Map<string, Uint8Array<ArrayBuffer>>();

/** A refusal no cache keeps. */
export const memberFilmRefusal = (status: 404 | 416, headers: Record<string, string> = {}): Response =>
  new Response(status === 404 ? "Not found" : null, { status, headers: { ...headers, "cache-control": "no-store" } });

export async function memberFilmResponse(file: string, range: string | null): Promise<Response> {
  const type = FILES.get(file);
  if (!type) return memberFilmRefusal(404);
  let body = held.get(file);
  if (!body) {
    const read = await getObject(`media/${file}`);
    if (!read) return memberFilmRefusal(404);
    body = new Uint8Array(read);
    held.set(file, body);
  }
  const size = body.byteLength;
  const headers: Record<string, string> = { "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=86400" };
  const whole = () => new Response(body, { headers: { ...headers, "content-length": String(size) } });
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (!m || (m[1] === "" && m[2] === "")) return whole();
  // "bytes=a-b", "bytes=a-" or the last n bytes, "bytes=-n"; a reversed "bytes=5-2" is not a range, so it is ignored
  if (m[1] !== "" && m[2] !== "" && Number(m[1]) > Number(m[2])) return whole();
  const start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start > end || start >= size) return memberFilmRefusal(416, { "content-range": `bytes */${size}` });
  return new Response(body.subarray(start, end + 1), {
    status: 206,
    headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
  });
}

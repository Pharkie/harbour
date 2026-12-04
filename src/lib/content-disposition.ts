export type Disposition = "inline" | "attachment";

/** Longest name sent, in characters. */
const MAX_NAME = 200;

/**
 * The `content-disposition` header for a file served under `name`.
 *
 * A header value must be Latin-1, so a name with a character beyond it (the
 * "Ł" of "Łódź", an emoji) makes `new Response` throw and the route 500s. So
 * a name that is not plain ASCII goes out twice (RFC 6266): an ASCII stand-in
 * in `filename="…"` for a client that reads only that, and the real name,
 * UTF-8 and percent-encoded, in `filename*`, which browsers prefer. A plain
 * ASCII name is sent once, as it is. An empty name is sent as `fallback`.
 *
 * Every header of this name set in `src/` comes from here
 * (tests/unit/content-disposition-chokepoint.test.ts).
 */
export function contentDisposition(disposition: Disposition, name: string, fallback = "download"): string {
  const clean =
    // eslint-disable-next-line no-control-regex -- control characters are what this strips: a CR or LF would end the header.
    Array.from(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim())
      .slice(0, MAX_NAME)
      .join("") || fallback;
  const ascii = clean
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/gu, "_")
    .replace(/["\\]/g, "_");
  if (ascii === clean) return `${disposition}; filename="${clean}"`;
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeExtValue(clean)}`;
}

/** RFC 5987 value-chars: `encodeURIComponent` leaves `'()*` bare, which the grammar does not allow. */
function encodeExtValue(s: string): string {
  return encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// The one admin fetch helper: JSON in/out, throws a useful Error on a non-2xx
// (the API's `{ error }` message when present, else `HTTP <status>`). Replaces the
// near-identical `api<T>` copies that had drifted across the admin sections
// (some handled 204, some empty bodies, some not). Use this everywhere.
//
//   await api("PATCH", `/api/institutions/${id}`, { approved: true });
//   const { institutions } = await api<{ institutions: Inst[] }>("GET", "/api/institutions?all=1");
/**
 * `keepalive` — for the one kind of request that is started as the page goes.
 *
 * 🛑 AN ORDINARY FETCH IS CANCELLED ON UNLOAD, and Website → Navigation flushes
 * its pending reorder from `pagehide`. So a drag followed within 250 ms by a
 * click on "View site" was thrown away, silently, and the person arrived on the
 * site they had just reordered to find it unchanged. The browser keeps a
 * `keepalive` request alive past the document; the payload cap is 64 KB, which
 * a list of uuids is nowhere near.
 */
export type ApiOptions = { keepalive?: boolean };

export async function api<T>(method: string, url: string, body?: unknown, options?: ApiOptions): Promise<T> {
  const r = await fetch(url, {
    method,
    // `!== undefined` (not truthy) so an explicit empty/false body is still sent,
    // and a bodyless GET/DELETE carries no content-type.
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    keepalive: options?.keepalive,
  });
  if (r.status === 204) return undefined as T;
  const data: unknown = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = typeof data === "object" && data !== null && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${r.status}`;
    throw new Error(msg);
  }
  return data as T;
}

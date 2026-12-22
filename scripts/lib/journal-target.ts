// Which databases `db:repair-journal` rewrites without being told --force.

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

const target = (url: string): { host: string; port: number } | null => {
  try {
    const u = new URL(url);
    return { host: u.hostname, port: Number(u.port) || 5432 };
  } catch {
    return null;
  }
};

/** `url` is on this machine, or on the dev server `server` (HARBOUR_PG_SERVER,
 *  `postgres://user@host:port`): that host and port and no other. */
export function isDevDatabase(url: string, server: string | undefined): boolean {
  const db = target(url);
  // `?host=` would send the connection somewhere the URL's own host is not.
  if (!db || new URL(url).searchParams.has("host")) return false;
  if (LOOPBACK.has(db.host)) return true;
  const dev = server ? target(server) : null;
  return !!dev && !!dev.host && db.host === dev.host && db.port === dev.port;
}

// Which databases `db:repair-journal` rewrites without being told --force.

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

/** The port postgres.js would connect to: the URL's, else PGPORT, else 5432. */
const target = (url: string, pgPort: string | undefined): { host: string; port: number } | null => {
  try {
    const u = new URL(url);
    return { host: LOOPBACK.has(u.hostname) ? "localhost" : u.hostname, port: Number(u.port || pgPort) || 5432 };
  } catch {
    return null;
  }
};

/**
 * `url` is the dev server `server` (HARBOUR_PG_SERVER, `postgres://user@host:port`):
 * that host and port and no other, so a tunnel to another database on a local
 * port is refused. With no server named, anything on this machine.
 */
export function isDevDatabase(url: string, server: string | undefined, pgPort: string | undefined = process.env.PGPORT): boolean {
  const db = target(url, pgPort);
  // `?host=` would send the connection somewhere the URL's own host is not.
  if (!db || new URL(url).searchParams.has("host")) return false;
  if (!server) return db.host === "localhost";
  const dev = target(server, pgPort);
  return !!dev && !!dev.host && db.host === dev.host && db.port === dev.port;
}

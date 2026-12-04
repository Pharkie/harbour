import { sql } from "drizzle-orm";

import { db } from "../db/client.js";

// Service-layer home for the readiness probe's DB check, so the /api/health route
// stays a thin transport wrapper and the db client never leaks into pages/ (the
// API-first layering rule in CLAUDE.md). Returns true when the DB answers a
// trivial query, false on any error — the route maps that to 200/503.
export async function pingDb(): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

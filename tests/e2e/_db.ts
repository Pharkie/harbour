import { expect } from "@playwright/test";
import postgres from "postgres";

/**
 * One short connection to the server's database, for arranging a precondition
 * the app deliberately has no route for.
 *
 * DATABASE_URL is the server's: the gate sets it per shard, and global setup
 * reads it from `.env` for a bare `bunx playwright test`.
 */
export async function withDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = process.env.DATABASE_URL;
  expect(url, "DATABASE_URL: the server's database, set by global setup").toBeTruthy();
  const sql = postgres(url!, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

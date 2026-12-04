import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getTestDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * Columns a contract migration dropped. Every test of their table runs on the
 * shape without them, so the column being gone is the whole of what is left
 * to pin:
 *
 *   - `_drop_campaign_body_html.sql`: a campaign's message lives in `blocks`
 *     alone.
 *   - `_drop_submission_first_registered.sql`: the first registration date is
 *     the member's alone.
 */
const DROPPED = [
  ["email_campaigns", "body_html"],
  ["accreditation_submissions", "ukcp_first_registered"],
] as const;

describe.skipIf(!hasDb)("columns a contract migration dropped (integration)", () => {
  it.each(DROPPED)("%s has no %s column", async (table, column) => {
    const db = await getTestDb();
    const cols = await db.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns where table_schema = current_schema() and table_name = ${table} and column_name = ${column}`,
    );
    expect([...cols]).toEqual([]);
  });
});

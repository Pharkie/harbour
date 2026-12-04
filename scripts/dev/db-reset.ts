/**
 * Drop every table, re-run the migrations, re-seed. The nuclear option for a dev
 * database that has drifted structurally.
 *
 * The seed itself now UPSERTS, so re-seeding already repairs the common case: a
 * column added to the fixture reaches rows that already exist. What it cannot fix
 * is drift the fixture has no opinion about — rows that should no longer exist, a
 * migration applied by hand, an enum value that has since been renamed. That is
 * what this is for.
 *
 * Guarded the same way as the seed, and deliberately more loudly: this one is
 * unrecoverable.
 */
import { sql } from "drizzle-orm";

import { db } from "../../src/db/client.js";
import { DEV_OWNER_LIKE } from "../../src/db/dev-owner.js";
import { ORG_DOMAIN } from "../../src/lib/org.js";
import { requireKnownArgs } from "../lib/known-args.js";

// Before anything else, and before the database is touched: no arguments exist.
requireKnownArgs(process.argv.slice(2), [], "usage: bun run db:reset   (takes no arguments; set DB_RESET_ALLOW_REMOTE=1 to reset a non-local database)");

const ORG_LOGIN_LIKE = `%@${ORG_DOMAIN}`;

const LOCAL = ["localhost", "127.0.0.1", "::1", "db", "postgres", "harbour-db"];

const host = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").hostname;
  } catch {
    return "";
  }
})();

if (process.env.DB_RESET_ALLOW_REMOTE !== "1" && host && !LOCAL.includes(host)) {
  console.error(`Refusing to reset: DATABASE_URL points at "${host}", not a local database.`);
  process.exit(1);
}

// A missing members table means an empty database, which is the case this script
// exists for, so treat it as nothing to protect rather than an error.
const [row] = await (async () => {
  try {
    return (await db.execute(sql`select count(*)::int as total, count(*) filter (where email not like '%@example.org' and email not like ${ORG_LOGIN_LIKE} and email not like ${DEV_OWNER_LIKE})::int as real_looking from members`)) as unknown as { total: number; real_looking: number }[];
  } catch {
    return [];
  }
})();

if (process.env.DB_RESET_ALLOW_REMOTE !== "1" && row && row.total > 20 && row.real_looking > row.total * 0.2) {
  console.error(`Refusing to reset: ${row.real_looking} of ${row.total} members look like real people, not fixtures.`);
  process.exit(1);
}

console.log(`Resetting the database at ${host || "(unparsed host)"}…`);
// Drop the schema rather than truncating: it takes the tables and enums with it,
// which is the whole point of reaching for this instead of a re-seed.
await db.execute(sql`drop schema if exists public cascade`);
await db.execute(sql`create schema public`);
// And drop Drizzle's OWN bookkeeping, which lives in a separate `drizzle` schema.
// Leaving it behind is a trap I fell into writing this: db:migrate then believes
// every migration is already applied, creates nothing, and the next command fails
// on a database with zero tables and no obvious reason why.
await db.execute(sql`drop schema if exists drizzle cascade`);
console.log("Schema dropped. Now run:  bun run db:migrate && bun run db:seed");
process.exit(0);

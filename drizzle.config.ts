import { defineConfig } from "drizzle-kit";

// Migrations are generated from the schema barrel into src/db/migrations/
// (see CLAUDE.md). `db:generate` emits SQL; applying it needs a DB connection
// and a driver, wired up once the runtime (D2) is settled.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./src/db/migrations",
  // Used by `db:migrate` / `db:push` / studio. `db:generate` needs no DB.
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The migration folders the guards read. The private repo Harbour is cut from
// holds the applied history in src/db/migrations/ and the one baseline in src/db/baseline/;
// the public tree has only src/db/migrations/, which starts at that baseline
// (scripts/lib/public-cut.ts writes it there). Each guard runs over every
// folder present, so the rules a new migration must keep are held in both.

export interface MigrationFolder {
  /** Relative to the repo root, for test names. */
  name: string;
  dir: string;
  /** Starts at the baseline (no applied history before it), so a guard's
   *  checks against particular historical migrations do not apply. */
  fromBaseline: boolean;
}

const ROOT = join(import.meta.dirname, "../..");

export const MIGRATION_FOLDERS: MigrationFolder[] = ["src/db/migrations", "src/db/baseline"]
  .filter((name) => existsSync(join(ROOT, name, "meta/_journal.json")))
  .map((name) => {
    const dir = join(ROOT, name);
    const first = (JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] }).entries[0];
    return { name, dir, fromBaseline: !!first && /_baseline$/.test(first.tag) };
  });

// Every tree has src/db/migrations; without it each guard's describe.each
// would be empty and pass in silence.
if (!MIGRATION_FOLDERS.some((f) => f.name === "src/db/migrations")) {
  throw new Error("src/db/migrations/meta/_journal.json not found: the migration guards would read nothing");
}

/** The applied history, when this tree holds it (the private repo it is cut from). */
export const HISTORY: MigrationFolder | undefined = MIGRATION_FOLDERS.find((f) => !f.fromBaseline);

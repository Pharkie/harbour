import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { EMAILS_ACTIONS } from "./staff-actions/emails.js";
import { EVENTS_ACTIONS } from "./staff-actions/events.js";
import { JOURNAL_ACTIONS } from "./staff-actions/journal.js";
import { MEMBERSHIP_ACTIONS } from "./staff-actions/membership.js";
import { ORGANISATION_ACTIONS } from "./staff-actions/organisation.js";
import { PEOPLE_ACTIONS } from "./staff-actions/people.js";
import { REPORTS_ACTIONS } from "./staff-actions/reports.js";
import { SHARED_ACTIONS } from "./staff-actions/shared.js";
import type { Entry, Needs } from "./staff-actions/types.js";
import { WEBSITE_ACTIONS } from "./staff-actions/website.js";

export { NOTHING, type Entry, type Need, type Needs } from "./staff-actions/types.js";

/**
 * WHAT EVERY STAFF ACTION NEEDS (docs/staff-permissions.md §2.5, "Test it so
 * it cannot drift", item 4): ACTIONS names what each exported function in
 * src/services that takes an actor needs, in the agreed matrix's words: a
 * capability and a level from ACCESS (lib/capabilities.ts).
 *
 * Not a test file. staff-actions-classified.test.ts checks the table names
 * every such function and nothing else, with no database, so `--fast` runs
 * it; tests/integration/staff-actions.integration.test.ts runs every action
 * in it as every role.
 *
 * The needs that are not a capability:
 *   - `People read|write`: the People section gate (SECTION_COVERS), for the
 *     actions spanning several rows of the record.
 *   - `event read|edit`: Events on one event, where the organiser's scope is
 *     honoured (services/event-access.ts). `events` is the whole section.
 *   - `<cap> part`: any grant of it, whole or scoped (`reaches`).
 *   - `record`: a person's record opens (`opensRecord`).
 *   - `superadmin`, `staff`: the role itself, not a capability.
 *   - `a + b`: two gates, both asked. `a or b`: either one lets it through.
 *   - `self`: a member's own things; no staff role is asked. Not run as
 *     every role, and a route calling one acts on the signed-in person, so is
 *     not swept.
 *   - `none`: the actor is recorded, or picks what is shown, or the caller
 *     has gated first; the gates themselves. Not run as every role.
 */

// 🛑 ONE FILE PER AREA (staff-actions/<area>.ts), as lib/mcp-tools/ is: a
// builder adds its service files' rows to its own area's file only. ACTIONS is
// their merge; a service file two areas both name is in DOUBLED, and
// staff-actions-classified.test.ts fails on it.
const AREAS: Record<string, Record<string, Record<string, Entry>>> = {
  people: PEOPLE_ACTIONS,
  membership: MEMBERSHIP_ACTIONS,
  events: EVENTS_ACTIONS,
  website: WEBSITE_ACTIONS,
  journal: JOURNAL_ACTIONS,
  emails: EMAILS_ACTIONS,
  reports: REPORTS_ACTIONS,
  organisation: ORGANISATION_ACTIONS,
  shared: SHARED_ACTIONS,
};

/** Service files two areas both name, as "file: area, area". */
export const DOUBLED: string[] = [];
export const ACTIONS: Record<string, Record<string, Entry>> = {};
const placedBy: Record<string, string> = {};
for (const [area, files] of Object.entries(AREAS))
  for (const [file, fns] of Object.entries(files)) {
    if (file in ACTIONS) DOUBLED.push(`${file}: ${placedBy[file]}, ${area}`);
    ACTIONS[file] = fns;
    placedBy[file] = area;
  }

export const SERVICES = join(import.meta.dirname, "../../src/services");

/** Each exported function whose parameters include an actor, with its
 *  parameters as written (`name: type`). */
function actorFunctions(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of readdirSync(SERVICES).filter((f) => f.endsWith(".ts"))) {
    const src = readFileSync(join(SERVICES, file), "utf8");
    for (const m of src.matchAll(/^export (?:async )?function (\w+)(?:<[^(]*>)?\(/gm)) {
      const params: string[] = [];
      let cur = "";
      for (let i = m.index! + m[0].length, depth = 1; depth > 0; i++) {
        const ch = src[i]!;
        if ("([{<".includes(ch)) depth++;
        else if (")]}>".includes(ch) && src[i - 1] !== "=") depth--;
        if (depth === 0 || (ch === "," && depth === 1)) {
          params.push(cur.trim());
          cur = "";
        } else cur += ch;
      }
      if (params.some((p) => /\bactor\??: Actor\b|^who: Who\b/.test(p))) found.set(`${file.replace(/\.ts$/, "")}.${m[1]}`, params.filter(Boolean));
    }
  }
  return found;
}

export const FOUND = actorFunctions();

/** Where `file.fn` is defined: a service split into modules keeps a door file
 *  (services/accreditation.ts) that re-exports each function from the module
 *  holding it, and callers import from the door. */
export function homeOf(file: string, fn: string): string {
  let src = "";
  try {
    src = readFileSync(join(SERVICES, `${file}.ts`), "utf8");
  } catch {
    return `${file}.${fn}`;
  }
  for (const m of src.matchAll(/^export \{([^}]+)\} from "\.\/([\w-]+)\.js";/gm))
    if (m[1]!.split(",").some((part) => part.replace(/^\s*type\s+/, "").trim() === fn)) return `${m[2]}.${fn}`;
  return `${file}.${fn}`;
}
export const TABLE = new Map<string, Entry>(Object.entries(ACTIONS).flatMap(([file, fns]) => Object.entries(fns).map(([fn, e]) => [`${file}.${fn}`, e] as const)));
export const needOf = (e: Entry): Needs => (Array.isArray(e) ? e[0] : e);

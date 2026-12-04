/**
 * Author identity keys — `journal_authors.source_ref`, in one place.
 *
 * 🛑 TWO SCHEMES, AND THEY SLUG DIFFERENTLY. Both are live on prod:
 *
 *   · `ojs:author:<slug>`  — the OJS migration (scripts/migrate/ojs-map.ts).
 *     Its slug normalises to NFKD and strips combining marks first, so
 *     "José Ortega" keys as `jose-ortega`.
 *   · `name:<slug>`        — the pipeline importer (services/journal-import.ts),
 *     which never normalised. The same name keys as `jos-ortega` there.
 *
 * They are NOT interchangeable and this module does not try to make them one:
 * a row's key stays in the scheme it was minted in, and a rename recomputes it
 * with that scheme's own slug. Folding them together would re-key every
 * accented author on prod and split them from their own articles at the next
 * import.
 *
 * Client-safe: pure string work, no db, no services. The admin island reads the
 * same functions the services do (see CLAUDE.md, shared vocabulary).
 */

const OJS_PREFIX = "ojs:author:";
const LIVE_PREFIX = "name:";

/** The OJS migration's slug: accents folded away before the alphabet filter. */
export function ojsAuthorSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The pipeline importer's slug: no normalisation, by history. */
export function liveAuthorSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** `ojs:author:<slug>` — the migration's dedup key for one author. */
export function ojsAuthorKey(name: string): string {
  return `${OJS_PREFIX}${ojsAuthorSlug(name) || "anon"}`;
}

/** `name:<slug>` — the pipeline importer's dedup key for one author. */
export function liveAuthorKey(name: string): string {
  return `${LIVE_PREFIX}${liveAuthorSlug(name)}`;
}

/**
 * The `source_ref` a renamed author should carry.
 *
 * 🛑 THE WHOLE POINT OF THE RENAME PATH. `source_ref` is a slug of the NAME, so
 * a row renamed without it keeps a key nobody will look the author up under:
 * the next import finds nothing, inserts a duplicate with `member_id` null, and
 * orphans the original row and its member link
 * (docs/journal-content-corrections.md, "Author name changes").
 *
 * A key in neither scheme is left exactly as it was — it was not derived from
 * the name, so renaming the person says nothing about it. Same for null.
 */
export function recomputeAuthorSourceRef(sourceRef: string | null, name: string): string | null {
  if (sourceRef === null) return null;
  if (sourceRef.startsWith(OJS_PREFIX)) return ojsAuthorKey(name);
  if (sourceRef.startsWith(LIVE_PREFIX)) return liveAuthorKey(name);
  return sourceRef;
}

/** Is this key one a rename would recompute? */
export function isDerivedAuthorKey(sourceRef: string | null): boolean {
  return sourceRef !== null && (sourceRef.startsWith(OJS_PREFIX) || sourceRef.startsWith(LIVE_PREFIX));
}

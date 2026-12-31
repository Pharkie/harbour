import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";

import { and, desc, eq, isNotNull, lt, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { journalArchiveBuilds, journalArticles, journalIssues, members } from "../db/schema/index.js";
import { env } from "../lib/env.js";
import { ZipWriter } from "../lib/zip.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { buildArchivePlan, journalMetadataEntries } from "./journal-export.js";
import { getObject } from "./storage.js";
import { nameOf } from "../lib/member-name.js";

// ─────────────────────────────────────────────────────────────────────────────
// THE JOURNAL'S FILES, WITHOUT A SERVER LOGIN.
//
// The catalogue export is a button — a few megabytes of CSV, built and
// downloaded inside one request. The FILES are about 626 MB across 4,400
// galleys, so they are built here, and a trustee holding the admin password
// can take the journal and not only its catalogue, with no SSH, checkout or
// database URL: the bus-factor gap the whole off-ramp exists to close.
//
// Why a background job rather than a bigger download: 626 MB through the app
// process would hold the request open for minutes, lose everything if the
// connection dropped, and (with the in-memory writer) sit in RSS the whole time.
// A job writes it once to disk with lib/zip.ts's ZipWriter, and Caddy serves the file
// with range support, so the download is resumable and never touches the app.
//
// 🛑 AND IT EXPIRES, and that is not tidiness: a 626 MB copy of the whole
// journal with no retention rule is a second archive nobody is managing.
// Seven days is long enough to collect and short enough to forgive being
// forgotten. `expiresAt` is stamped at REQUEST time, so a build that never
// finishes still expires.
// ─────────────────────────────────────────────────────────────────────────────

/** How long a built archive stays downloadable. */
export const ARCHIVE_TTL_DAYS = 7;

/**
 * Where builds live, under the uploads volume rather than R2: R2 is wired up
 * in services/storage.ts but is not configured in production, and an off-ramp
 * that depends on an unconfigured integration is not an off-ramp.
 *
 * 🛑 Deliberately NOT under the storage-key namespace the galleys use. These are
 * derived, disposable files: the nightly uploads backup should not be carrying a
 * 626 MB copy of data it is already backing up article by article.
 */
const BUILD_DIR = "journal-archive-builds";
const buildDir = (): string => join(env("STORAGE_DIR") ?? "/data/uploads", BUILD_DIR);
const buildPath = (id: string): string => join(buildDir(), `${id}.zip`);

export type ArchiveBuild = {
  id: string;
  status: "queued" | "building" | "ready" | "failed" | "expired";
  requestedByLabel: string;
  sizeBytes: number | null;
  fileCount: number | null;
  missingCount: number;
  error: string | null;
  createdAt: Date;
  readyAt: Date | null;
  expiresAt: Date;
  /** Convenience for the UI, so it does not re-derive the rule. */
  downloadable: boolean;
  /**
   * An issue or article has been added since this was prepared, so the archive
   * no longer matches the journal. Computed, so the reader need not compare a
   * build date against their own memory of what was published.
   */
  staleSince: Date | null;
};

const toBuild = (r: typeof journalArchiveBuilds.$inferSelect, now: Date, staleSince: Date | null = null): ArchiveBuild => ({
  id: r.id,
  status: r.status as ArchiveBuild["status"],
  requestedByLabel: r.requestedByLabel,
  sizeBytes: r.sizeBytes,
  fileCount: r.fileCount,
  missingCount: r.missingCount,
  error: r.error,
  createdAt: r.createdAt,
  readyAt: r.readyAt,
  expiresAt: r.expiresAt,
  downloadable: r.status === "ready" && r.expiresAt > now,
  staleSince,
});

/**
 * Ask for an archive. Returns immediately with a queued row.
 *
 * Superadmin, matching the catalogue export it sits beside — this is the same
 * act at a larger size.
 */
export async function requestArchiveBuild(actor: Actor, now: Date = new Date()): Promise<ArchiveBuild> {
  assertSuperadmin(actor);

  // 🛑 One build at a time. Two concurrent 626 MB builds would double the disk
  // and the CPU for no benefit, and the honest answer to "build it again while
  // one is running" is to hand back the one already running.
  const [running] = await db
    .select()
    .from(journalArchiveBuilds)
    .where(eq(journalArchiveBuilds.status, "building"))
    .limit(1);
  if (running) return toBuild(running, now);
  const [queued] = await db.select().from(journalArchiveBuilds).where(eq(journalArchiveBuilds.status, "queued")).limit(1);
  if (queued) return toBuild(queued, now);

  let label = "Unknown";
  if (actor?.id) {
    const [who] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
    if (who) label = nameOf(who) || who.email;
  }

  const expiresAt = new Date(now.getTime() + ARCHIVE_TTL_DAYS * 24 * 60 * 60 * 1000);
  const [row] = await db
    .insert(journalArchiveBuilds)
    .values({ requestedBy: actor?.id ?? null, requestedByLabel: label, expiresAt })
    .returning();

  // The audit line goes in at REQUEST time, not on completion: the decision to
  // take a copy of the whole journal is the thing worth recording, and a build
  // that fails halfway was still a decision somebody made.
  await recordAudit({
    actor,
    action: "export.journal",
    subjectLabel: "file archive",
    detail: { buildId: row!.id, expiresAt: expiresAt.toISOString() },
  });

  return toBuild(row!, now);
}

/** The most recent build, and whether the journal has moved on since. */
export async function latestArchiveBuild(actor: Actor, now: Date = new Date()): Promise<ArchiveBuild | null> {
  assertSuperadmin(actor);
  const [row] = await db.select().from(journalArchiveBuilds).orderBy(desc(journalArchiveBuilds.createdAt)).limit(1);
  if (!row) return null;

  // Anything added to the journal after the archive was prepared means the
  // archive is a copy of an older journal. `created_at` is what there is —
  // neither table has an updated_at — so this catches new issues and new
  // articles, which is the case that actually happens, and not a title edited
  // in place.
  const [newest] = await db
    .select({ at: sql<Date | null>`greatest(max(${journalArticles.createdAt}), (select max(${journalIssues.createdAt}) from ${journalIssues}))` })
    .from(journalArticles);
  const staleSince = newest?.at && row.readyAt && new Date(newest.at) > row.readyAt ? new Date(newest.at) : null;

  return toBuild(row, now, staleSince);
}

/**
 * Build one archive. Called by the job runner, never from a request.
 *
 * Writes straight to a file handle through lib/zip.ts's ZipWriter, so peak memory is
 * one galley rather than the whole archive.
 */
export async function runArchiveBuild(buildId: string, now: Date = new Date()): Promise<ArchiveBuild> {
  const [row] = await db.select().from(journalArchiveBuilds).where(eq(journalArchiveBuilds.id, buildId)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such archive build.");
  // Builds run one at a time, so one already "building" lost its process part way
  // (a restart, or killed for memory). It fails where the admin can see it: left
  // as it is, it would block every new build until it expired.
  if (row.status === "building") {
    await rm(buildPath(buildId), { force: true }).catch(() => {});
    const [failed] = await db
      .update(journalArchiveBuilds)
      .set({ status: "failed", error: "Harbour restarted before this was finished. Build it again." })
      .where(eq(journalArchiveBuilds.id, buildId))
      .returning();
    return toBuild(failed!, now);
  }
  if (row.status !== "queued") return toBuild(row, now);

  await db.update(journalArchiveBuilds).set({ status: "building" }).where(eq(journalArchiveBuilds.id, buildId));

  const path = buildPath(buildId);
  try {
    // Both halves, from the same plan. file-manifest.csv names a path for every
    // galley and the galleys are written at those paths, so the manifest cannot
    // promise a name this archive does not use.
    const plan = await buildArchivePlan({ role: "superadmin" });
    const metadata = await journalMetadataEntries({ role: "superadmin" }, now);

    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, "w");
    let missing = 0;
    const missingKeys: string[] = [];
    try {
      const zip = new ZipWriter(async (chunk) => {
        await handle.write(chunk);
      }, now);

      // 🛑 THE SPREADSHEETS GO IN FIRST, and there is exactly one archive: one
      // file is the whole journal, so nobody has to work out which half they
      // want, and nobody ends up holding the index without the articles.
      //
      // First in the zip so they are the first thing a reader sees on opening it.
      for (const entry of metadata.entries) {
        await zip.add(entry.path, entry.data);
      }

      for (const file of plan.files) {
        const bytes = await getObject(file.storageKey);
        if (!bytes) {
          // Counted and named. An archive quietly missing galleys is worse than
          // one that says which are missing.
          missing++;
          if (missingKeys.length < 25) missingKeys.push(file.storageKey);
          continue;
        }
        await zip.add(file.archivePath, bytes);
      }

      // A README inside the tree, so the archive explains itself with no access
      // to this repository. The catalogue zip carries the full one; this is the
      // pointer back to it.
      const stats = await zip.finish();
      await handle.close();

      // 🛑 One archive on disk, not one per press. Preparing a fresh copy is the
      // normal thing to do when a new issue is published, and each previous
      // copy (about 585 MB) would otherwise sit until its own seven days ran
      // out, on the volume the journal lives on. The ROW stays, as always.
      for (const old of await db.select().from(journalArchiveBuilds).where(and(eq(journalArchiveBuilds.status, "ready"), isNotNull(journalArchiveBuilds.fileKey)))) {
        if (old.id === buildId) continue;
        await rm(buildPath(old.id), { force: true }).catch(() => {});
        await db.update(journalArchiveBuilds).set({ status: "expired", fileKey: null }).where(eq(journalArchiveBuilds.id, old.id));
      }

      const [done] = await db
        .update(journalArchiveBuilds)
        .set({
          status: "ready",
          fileKey: `${BUILD_DIR}/${buildId}.zip`,
          sizeBytes: stats.bytes,
          fileCount: stats.entries,
          missingCount: missing,
          readyAt: now,
          error: missingKeys.length ? `Missing from storage: ${missingKeys.join(", ")}` : null,
        })
        .where(eq(journalArchiveBuilds.id, buildId))
        .returning();
      return toBuild(done!, now);
    } catch (e) {
      await handle.close().catch(() => {});
      throw e;
    }
  } catch (e) {
    // A half-written zip is not a zip — remove it rather than leaving something
    // that looks downloadable.
    await rm(path, { force: true }).catch(() => {});
    const [failed] = await db
      .update(journalArchiveBuilds)
      .set({ status: "failed", error: e instanceof Error ? e.message : String(e) })
      .where(eq(journalArchiveBuilds.id, buildId))
      .returning();
    return toBuild(failed!, now);
  }
}

/** The file to serve, or a reason not to. Superadmin, and expiry is enforced
 *  here rather than trusted from the UI. */
export async function archiveBuildFile(actor: Actor, buildId: string, now: Date = new Date()): Promise<{ path: string; filename: string; sizeBytes: number }> {
  assertSuperadmin(actor);
  const [row] = await db.select().from(journalArchiveBuilds).where(eq(journalArchiveBuilds.id, buildId)).limit(1);
  if (!row || !row.fileKey) throw new ServiceError("not_found", "No such archive.");
  if (row.status !== "ready") throw new ServiceError("invalid", `That archive is ${row.status}, not ready.`);
  if (row.expiresAt <= now) {
    throw new ServiceError("invalid", `That archive expired on ${row.expiresAt.toISOString().slice(0, 10)}. Build a new one — it takes a few minutes.`);
  }
  return {
    path: buildPath(buildId),
    filename: `harbour-journal-archive-${row.createdAt.toISOString().slice(0, 10)}.zip`,
    sizeBytes: row.sizeBytes ?? 0,
  };
}

/**
 * Delete expired archives. Runs nightly.
 *
 * 🛑 The FILE is what matters here, not the row. The row is a few hundred bytes
 * of history worth keeping — who took a copy of the journal and when is exactly
 * the sort of question this platform is supposed to be able to answer — so it is
 * marked `expired` rather than deleted, and only the 626 MB goes.
 */
export async function sweepExpiredArchives(now: Date = new Date()): Promise<{ deleted: number; freedBytes: number }> {
  const stale = await db
    .select()
    .from(journalArchiveBuilds)
    .where(and(lt(journalArchiveBuilds.expiresAt, now), isNotNull(journalArchiveBuilds.fileKey)));

  let deleted = 0;
  let freedBytes = 0;
  for (const row of stale) {
    await rm(buildPath(row.id), { force: true }).catch(() => {});
    await db.update(journalArchiveBuilds).set({ status: "expired", fileKey: null }).where(eq(journalArchiveBuilds.id, row.id));
    deleted++;
    freedBytes += row.sizeBytes ?? 0;
  }

  // A build that never finished also expires — it is stuck, and leaving it
  // "building" for ever would block the next request through the one-at-a-time
  // guard in requestArchiveBuild().
  await db
    .update(journalArchiveBuilds)
    .set({ status: "expired" })
    .where(and(lt(journalArchiveBuilds.expiresAt, now), eq(journalArchiveBuilds.status, "building")));
  await db
    .update(journalArchiveBuilds)
    .set({ status: "expired" })
    .where(and(lt(journalArchiveBuilds.expiresAt, now), eq(journalArchiveBuilds.status, "queued")));

  return { deleted, freedBytes };
}

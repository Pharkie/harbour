import { rm } from "node:fs/promises";

import { and, desc, eq, inArray, lt, ne } from "drizzle-orm";

import { db } from "../db/client.js";
import { journalIssueBuilds, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { nameOf } from "../lib/member-name.js";

// ─────────────────────────────────────────────────────────────────────────────
// PUBLISHING AN ISSUE FROM THE BROWSER — the state of one build.
//
// 🛑 THE GAP THIS CLOSES. Publishing a journal issue is the last thing the
// Society cannot do without a developer: a checkout, a Python virtualenv, the
// private corpus, a terminal and a DATABASE_URL. Everything else the office does
// — members, events, emails, donations, erasure, exports — is a screen. It is
// permanent rather than transitional, too: OJS retires at cut-over, and after
// that the scripts are the only route there is.
//
// The work runs in a separate container over HTTP (scripts/pipeline/server.py),
// in a directory on a shared volume. THIS IS THE STATE OF RECORD — the service
// keeps only enough to survive its own restart — so the screen reads these rows
// and a build does not depend on that container still being up.
//
// Design, including why a second container rather than Python in the app image:
// docs/journal-pipeline-server.md.
// ─────────────────────────────────────────────────────────────────────────────

/** How long a build's working directory is kept before the sweep removes it. */
export const BUILD_TTL_DAYS = 14;

/** The wizard's states, in order. `failed` is terminal until a stage re-runs. */
export const BUILD_STATUSES = [
  "uploaded",
  "deriving",
  "awaiting_review",
  "building",
  "awaiting_publish",
  "published",
  "failed",
  // Deliberately thrown away. NOT `failed`: a failed build is resumable and
  // the wizard rightly reopens it, so a discard marked failed would come
  // straight back from `latestIssueBuild` on reload, leaving no way out but
  // to publish the wrong PDF.
  "discarded",
] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];

/** The pipeline's stages, in the order the README runs them. */
export const BUILD_STAGES = ["derive", "validate", "split", "extract", "jats", "crossref", "galleys"] as const;
export type BuildStage = (typeof BUILD_STAGES)[number];

/** A build that is occupying the pipeline container right now. */
export const ACTIVE_STATUSES: BuildStatus[] = ["uploaded", "deriving", "awaiting_review", "building", "awaiting_publish"];

export type IssueBuild = {
  id: string;
  status: BuildStatus;
  stage: BuildStage | null;
  requestedByLabel: string;
  sourceFilename: string | null;
  volume: string | null;
  workKey: string | null;
  log: string | null;
  error: string | null;
  publishedIssueId: string | null;
  createdAt: Date;
  updatedAt: Date;
  publishedAt: Date | null;
  expiresAt: Date;
  expired: boolean;
};

type Row = typeof journalIssueBuilds.$inferSelect;

function toBuild(row: Row, now: Date): IssueBuild {
  return {
    id: row.id,
    status: row.status as BuildStatus,
    stage: (row.stage as BuildStage | null) ?? null,
    requestedByLabel: row.requestedByLabel,
    sourceFilename: row.sourceFilename,
    volume: row.volume,
    workKey: row.workKey,
    log: row.log,
    error: row.error,
    publishedIssueId: row.publishedIssueId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    publishedAt: row.publishedAt,
    expiresAt: row.expiresAt,
    expired: row.expiresAt.getTime() <= now.getTime(),
  };
}

async function labelFor(actor: Actor): Promise<string> {
  if (!actor?.id) return "Unknown";
  const [who] = await db
    .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email })
    .from(members)
    .where(eq(members.id, actor.id))
    .limit(1);
  if (!who) return "Unknown";
  return nameOf(who) || who.email;
}

/**
 * Start a build for an uploaded issue PDF.
 *
 * 🛑 ONE AT A TIME, and refused rather than queued. The pipeline container runs
 * one build at a time itself — `split4_normalize_authors.py` writes back to
 * authors.json, so two builds would race on the registry and the loser's new
 * authors would vanish — so accepting a second here would only move the refusal
 * somewhere less explainable. Handing back the running one, as the archive build
 * does, would be wrong for the same reason it is right there: an archive is the
 * same for everybody, an issue is a different issue.
 */
export async function startIssueBuild(
  actor: Actor,
  opts: { sourceFilename: string; articleId?: string; titleProvisional?: boolean },
  now: Date = new Date(),
): Promise<IssueBuild> {
  assertSection(actor, "journal", "write");

  // 🛑 STRIP THE PATH HERE TOO, not only where the file is written. The name
  // comes from a multipart part and is attacker-chosen; stored raw, a
  // traversal string would be echoed back in the "another issue is being
  // published" message and kept in the audit log. The route also calls
  // basename() before writing — two places, because this is the one that
  // reaches the database.
  const filename = opts.sourceFilename.trim().replace(/^.*[/\\]/, "").replace(/^\.+/, "");
  if (!filename) throw new ServiceError("invalid", "The uploaded file needs a name.");
  if (!/\.pdf$/i.test(filename)) throw new ServiceError("invalid", opts.articleId ? "An article is a PDF." : "An issue is a PDF.");

  const [active] = await db
    .select()
    .from(journalIssueBuilds)
    .where(inArray(journalIssueBuilds.status, ACTIVE_STATUSES))
    .limit(1);
  if (active) {
    // "invalid" rather than a conflict code: ServiceError's union is
    // forbidden | not_found | invalid, and a 400 with this message says the
    // useful thing.
    throw new ServiceError(
      "invalid",
      `Another issue is being published (${active.volume ?? active.sourceFilename ?? "in progress"}). Finish or discard it first.`,
    );
  }

  const expiresAt = new Date(now.getTime() + BUILD_TTL_DAYS * 24 * 60 * 60 * 1000);

  // 🛑 The SELECT above is a courtesy; THIS is the guarantee. A partial unique
  // index refuses a second active build, so two uploads landing together lose
  // the race in the database rather than both succeeding. Caught here so the
  // second one gets the same sentence as the check above rather than a 500.
  let row;
  try {
    [row] = await db
      .insert(journalIssueBuilds)
      .values({
        requestedBy: actor?.id ?? null,
        requestedByLabel: await labelFor(actor),
        status: "uploaded",
        sourceFilename: filename,
        // Set for an article rebuild, null for a whole issue. Both compete for
        // the same one-active slot, which is the pipeline container's own rule.
        articleId: opts.articleId ?? null,
        // The article was created from this upload, so its title is a
        // placeholder rather than something a person vouched for. The plan
        // reads this to decide whether the extracted-title check has anything
        // to compare against.
        articleTitleProvisional: opts.titleProvisional ?? false,
        expiresAt,
      })
      .returning();
  } catch (e) {
    if (String(e).includes("journal_issue_builds_one_active")) {
      throw new ServiceError("invalid", "Another issue or article is being processed. Finish or discard it first.");
    }
    throw e;
  }

  // The work directory is named for the row, so a directory on the box can be
  // traced to a row and back.
  await db.update(journalIssueBuilds).set({ workKey: row!.id, updatedAt: now }).where(eq(journalIssueBuilds.id, row!.id));

  // Recorded at START, not on publication: beginning to publish an issue is the
  // decision worth logging, and one abandoned half way was still a decision.
  await recordAudit({
    actor,
    action: "journal.issue.build.start",
    subjectLabel: filename,
    detail: { buildId: row!.id },
  });

  return toBuild({ ...row!, workKey: row!.id }, now);
}

/**
 * Mark a build as reading its contents. Set when the upload hands derive to
 * the pipeline; without it the screen says "Building" while the contents are
 * being read.
 */
export async function markDeriving(id: string, now: Date = new Date()): Promise<void> {
  await db
    .update(journalIssueBuilds)
    .set({ status: "deriving", stage: "derive", updatedAt: now })
    .where(and(eq(journalIssueBuilds.id, id), eq(journalIssueBuilds.status, "uploaded")));
}

/**
 * Mark a build as running a stage. The counterpart to `markDeriving`.
 *
 * 🛑 Written when the stage is handed over, so the screen has something to
 * poll. The pipeline 202s the moment it accepts a stage, `recordStageResult`
 * runs only from the GET reconciler once a stage has FINISHED, and the wizard
 * polls only while the status is deriving/building/uploaded. Without this,
 * "Save and build" leaves the status on `awaiting_review` and appears to do
 * nothing.
 */
export async function markBuilding(id: string, stage: BuildStage): Promise<void> {
  await db
    .update(journalIssueBuilds)
    // 🛑 DO NOT STAMP `updatedAt` HERE. It is the reconciler's watermark: the GET
    // route skips any stage result whose `finishedAt <= build.updatedAt`. Moving
    // it forward when a stage STARTS drops the result of the stage that just
    // finished — permanently, for that build. Only recordStageResult, which is
    // recording a finish, may advance it. The column is notNull/defaultNow with
    // no $onUpdate, so leaving it out does not change it.
    .set({ status: "building", stage, error: null })
    .where(eq(journalIssueBuilds.id, id));
}

/** The most recent build, whatever its state. Null if there has never been one. */
export async function latestIssueBuild(actor: Actor, now: Date = new Date()): Promise<IssueBuild | null> {
  assertSection(actor, "journal", "read");
  // Skip discarded builds — this is what the wizard reopens on load, so handing
  // one back put the screen straight into the state the user just left.
  const [row] = await db
    .select()
    .from(journalIssueBuilds)
    .where(ne(journalIssueBuilds.status, "discarded"))
    .orderBy(desc(journalIssueBuilds.createdAt))
    .limit(1);
  return row ? toBuild(row, now) : null;
}

/** The article a build is for, or null for a whole issue's. */
export async function buildArticle(actor: Actor, id: string): Promise<string | null> {
  assertSection(actor, "journal", "read");
  const [row] = await db.select({ articleId: journalIssueBuilds.articleId }).from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  return row?.articleId ?? null;
}

/** The article's most recent build, whatever its state. */
export async function latestArticleBuild(actor: Actor, articleId: string, now: Date = new Date()): Promise<IssueBuild | null> {
  assertSection(actor, "journal", "read");
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.articleId, articleId)).orderBy(desc(journalIssueBuilds.createdAt)).limit(1);
  return row ? toBuild(row, now) : null;
}

export async function getIssueBuild(actor: Actor, id: string, now: Date = new Date()): Promise<IssueBuild> {
  assertSection(actor, "journal", "read");
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such build.");
  return toBuild(row, now);
}

/** Where a build stands once `stage` has finished. */
export const statusAfter = (stage: BuildStage, ok: boolean): BuildStatus =>
  !ok ? "failed" : stage === "derive" || stage === "validate" ? "awaiting_review" : stage === "galleys" ? "awaiting_publish" : "building";

/**
 * Record what a stage did.
 *
 * 🛑 The log ACCUMULATES rather than replacing. A build is a sequence of stages
 * and the interesting failure is usually explained by something an earlier one
 * said — so keeping only the last stage's output would throw away the half of
 * the evidence that matters most.
 */
export async function recordStageResult(
  id: string,
  stage: BuildStage,
  result: { ok: boolean; log: string; error?: string | null; volume?: string | null },
  now: Date = new Date(),
): Promise<IssueBuild> {
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such build.");

  const header = `\n===== ${stage} — ${result.ok ? "ok" : "FAILED"} at ${now.toISOString()} =====\n`;
  const log = `${row.log ?? ""}${header}${result.log}`.slice(-500_000);

  const status = statusAfter(stage, result.ok);

  const [updated] = await db
    .update(journalIssueBuilds)
    .set({
      stage,
      status,
      log,
      error: result.ok ? null : (result.error ?? `The ${stage} stage failed.`),
      volume: result.volume ?? row.volume,
      updatedAt: now,
    })
    .where(eq(journalIssueBuilds.id, id))
    .returning();
  return toBuild(updated!, now);
}

/**
 * Keep the contents the office confirmed.
 *
 * A SNAPSHOT, not the working copy: the file in the build directory is what the
 * stages read and the only thing they obey. This is the record of what was
 * published, kept so it outlives the directory. Never fed back to the pipeline.
 */
export async function snapshotToc(id: string, toc: unknown, now: Date = new Date()): Promise<void> {
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such build.");
  await db.update(journalIssueBuilds).set({ tocJson: toc, updatedAt: now }).where(eq(journalIssueBuilds.id, id));
}

/** The issue is in Harbour. Terminal, and the audit line that matters. */
export async function markPublished(
  actor: Actor,
  id: string,
  issueId: string,
  now: Date = new Date(),
): Promise<IssueBuild> {
  assertSection(actor, "journal", "write");
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such build.");

  const [updated] = await db
    .update(journalIssueBuilds)
    .set({ status: "published", publishedIssueId: issueId, publishedAt: now, error: null, updatedAt: now })
    .where(eq(journalIssueBuilds.id, id))
    .returning();

  await recordAudit({
    actor,
    action: "journal.issue.build.publish",
    subjectLabel: row.volume ?? row.sourceFilename ?? "Issue build",
    detail: { buildId: id, issueId },
  });

  return toBuild(updated!, now);
}

/** Abandon a build, so the next one can start. The row and its log stay. */
export async function discardIssueBuild(actor: Actor, id: string, now: Date = new Date()): Promise<IssueBuild> {
  assertSection(actor, "journal", "write");
  const [row] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such build.");
  if (row.status === "published") throw new ServiceError("invalid", "That issue is already published.");

  const [updated] = await db
    .update(journalIssueBuilds)
    .set({ status: "discarded", error: "Discarded.", updatedAt: now })
    .where(eq(journalIssueBuilds.id, id))
    .returning();

  await recordAudit({
    actor,
    action: "journal.issue.build.discard",
    subjectLabel: row.volume ?? row.sourceFilename ?? "Issue build",
    detail: { buildId: id },
  });

  return toBuild(updated!, now);
}

/**
 * Builds whose working directory is past its expiry.
 *
 * 🛑 The ROW SURVIVES. Only the directory goes: a per-issue copy of every
 * galley, JATS file and PDF is a second copy of the journal with no retention
 * rule, but the record that an issue was published — and by whom — is the thing
 * the audit exists for. Same shape as `sweepExpiredArchives`.
 *
 * A PUBLISHED build is still swept: the issue is in Harbour by then, so the
 * working copy is redundant rather than precious.
 */
export async function sweepExpiredIssueBuilds(now: Date = new Date()): Promise<{ swept: number }> {
  // Only the working directory goes; the ROW survives (see above).
  const { buildWorkDir, isPipelineConfigured } = await import("./pipeline-client.js");
  if (!isPipelineConfigured()) return { swept: 0 };

  let swept = 0;
  for (const build of await expiredIssueBuilds(now)) {
    try {
      await rm(buildWorkDir(build.id), { recursive: true, force: true });
      swept += 1;
    } catch {
      // A directory already gone, or a path we cannot resolve, is not a reason
      // to abandon the rest of the sweep.
    }
  }
  return { swept };
}

export async function expiredIssueBuilds(now: Date = new Date()): Promise<IssueBuild[]> {
  const rows = await db
    .select()
    .from(journalIssueBuilds)
    .where(and(lt(journalIssueBuilds.expiresAt, now), eq(journalIssueBuilds.status, "published")));
  const stale = await db
    .select()
    .from(journalIssueBuilds)
    .where(and(lt(journalIssueBuilds.expiresAt, now), eq(journalIssueBuilds.status, "failed")));
  return [...rows, ...stale].map((r) => toBuild(r, now));
}

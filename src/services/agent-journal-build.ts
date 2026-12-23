import { baseUrl } from "../lib/env.js";
import { HarboursAlone } from "./agent-soon-email.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { untrusted } from "./mcp-shared.js";

// A PDF BUILD AS A KEY SEES IT (services/mcp-journal.ts `journal_build`): the
// plan, warnings and checks its screen shows, and the page where a person
// publishes it.
//
// 🛑 PUBLISHING IS HARBOUR'S ALONE. It registers DOIs at Crossref, which
// nothing withdraws, so no key has a way to do it.

const LOG_TAIL = 4_000;

/** The screen a build is checked and published on. */
export const buildLink = (articleId?: string | null): string => `${baseUrl()}/admin/journal/${articleId ?? "add-issue"}`;

/** The refusal of a publish, naming that screen. */
export function refusePublish(articleId?: string | null): never {
  throw new HarboursAlone({ what: "publish a journal build, which registers DOIs at Crossref and can't be undone", where: buildLink(articleId) });
}

/** An absolute path in the pipeline's container, cut to the file's name. */
const noPaths = (text: string | null): string | null => text?.replace(/(?<![\w./:-])\/(?:[^\s/'"]+\/)+/g, "") ?? null;

/** The contents as a key reads them: files by name, and the date marked as
 *  typed (a date-named key is otherwise left unmarked). */
function shownContents(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((v) => shownContents(v));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shownContents(v, k)]));
  if (typeof value !== "string") return value;
  return key === "date" ? untrusted(value) : noPaths(value);
}

/** One article's build, read and left as it is. */
async function articleBuild(actor: Actor, articleId: string): Promise<Record<string, unknown>> {
  const { activeRebuildFor, articleRebuildPlan, liveRebuildFor } = await import("./article-rebuild.js");
  const answer = { article_id: articleId, harbour_link: buildLink(articleId) };
  const live = await liveRebuildFor(actor, articleId);
  if (!live) {
    const { latestArticleBuild } = await import("./journal-issue-build.js");
    const last = await latestArticleBuild(actor, articleId);
    if (last?.status !== "failed") throw new ServiceError("not_found", "There is no build in progress for this article.");
    return { ready: false, failed: true, error: noPaths(last.error), still_to_do: "A person discards the build on that page, or uploads the PDF again.", ...answer };
  }
  const plan = await articleRebuildPlan(actor, articleId, { build: live });
  if (!plan) return { ready: false, still_to_do: "A stage is still to run, or running: opening that page carries it on.", ...answer };
  return {
    ready: true,
    plan,
    still_to_do: plan.refusals.length
      ? "Publishing is blocked until the refusals are fixed: send a corrected PDF, or a person discards the build on that page."
      : "A person checks what was read and publishes it on that page.",
    ...answer,
  };
}

/** An article's build, or without `articleId` the latest build. Starts nothing
 *  and changes no row: the open screen is what carries a build on. */
export async function journalBuild(actor: Actor, articleId?: string): Promise<Record<string, unknown>> {
  assertSection(actor, "journal", "write");
  if (articleId) return articleBuild(actor, articleId);
  const { latestIssueBuild, buildArticle } = await import("./journal-issue-build.js");
  const latest = await latestIssueBuild(actor);
  if (!latest) throw new ServiceError("not_found", "There is no build. upload_journal_pdf starts one.");
  const itsArticle = await buildArticle(actor, latest.id);
  if (itsArticle) return articleBuild(actor, itsArticle);
  const { issueBuildPlan, issueBuildState } = await import("./journal-build-view.js");
  const { build, toc } = await issueBuildState(actor, latest.id, { record: false });
  const waiting: Partial<Record<typeof build.status, string>> = {
    awaiting_review: "A person checks the contents and runs the build on that page.",
    awaiting_publish: "A person reads the warnings and publishes it on that page.",
    published: "Nothing: it is published.",
    failed: "A person reads the error and log, and discards or re-runs the build on that page.",
  };
  return {
    build: { id: build.id, status: build.status, stage: build.stage, file_name: build.sourceFilename, error: noPaths(build.error), log: noPaths(build.log)?.slice(-LOG_TAIL) ?? null },
    contents: shownContents(toc),
    plan: build.status === "awaiting_publish" ? await issueBuildPlan(actor, build.id, build.volume) : null,
    still_to_do: waiting[build.status] ?? "The pipeline is working, or a stage is still to run: opening that page carries it on.",
    harbour_link: buildLink(null),
  };
}

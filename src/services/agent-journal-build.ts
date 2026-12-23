import { baseUrl } from "../lib/env.js";
import { HarboursAlone } from "./agent-soon-email.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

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

export async function journalBuild(actor: Actor, articleId?: string): Promise<Record<string, unknown>> {
  assertSection(actor, "journal", "write");
  const harbour_link = buildLink(articleId);
  if (articleId) {
    const { articleRebuildPlan } = await import("./article-rebuild.js");
    // Reading the plan carries the build on a stage, as the screen's poll does.
    const plan = await articleRebuildPlan(actor, articleId);
    if (!plan) return { ready: false, still_to_do: "The PDF is still being read: call again in a minute.", harbour_link };
    return {
      ready: true,
      plan,
      still_to_do: plan.refusals.length
        ? "Publishing is blocked until the refusals are fixed: send a corrected PDF, or a person discards the build on that page."
        : "A person checks what was read and publishes it on that page.",
      harbour_link,
    };
  }
  const { latestIssueBuild } = await import("./journal-issue-build.js");
  const latest = await latestIssueBuild(actor);
  if (!latest) throw new ServiceError("not_found", "There is no issue build. upload_journal_pdf starts one.");
  const { issueBuildPlan, issueBuildState } = await import("./journal-build-view.js");
  const { build, toc } = await issueBuildState(actor, latest.id);
  const waiting: Partial<Record<typeof build.status, string>> = {
    awaiting_review: "A person checks the contents and runs the build on that page.",
    awaiting_publish: "A person reads the warnings and publishes it on that page.",
    published: "Nothing: it is published.",
    failed: "A person reads the error and log, and discards or re-runs the build on that page.",
    discarded: "Nothing: it was discarded.",
  };
  return {
    build: { id: build.id, status: build.status, stage: build.stage, file_name: build.sourceFilename, error: build.error, log: build.log?.slice(-LOG_TAIL) ?? null },
    contents: toc,
    plan: build.status === "awaiting_publish" ? await issueBuildPlan(actor, build.id) : null,
    still_to_do: waiting[build.status] ?? "The pipeline is working: call again in a minute.",
    harbour_link,
  };
}

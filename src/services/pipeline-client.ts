import { env } from "../lib/env.js";
import { ServiceError } from "./authz.js";
import { BUILD_STAGES, type BuildStage } from "./journal-issue-build.js";

// ─────────────────────────────────────────────────────────────────────────────
// TALKING TO THE PIPELINE CONTAINER.
//
// The journal's content pipeline is Python and runs in its own container
// (`harbour-pipeline`, scripts/pipeline/server.py) reachable only on the
// internal network. This is the only thing in the app that knows it exists.
//
// 🛑 WHY A SEPARATE CONTAINER, since this file is where somebody will wonder:
// the alternative was Python inside the app image, which would put a PDF parser
// with a real CVE history in the same process as every credential Harbour
// holds. The pipeline container has no database URL, no session secret and no
// email keys. See docs/journal-pipeline-server.md.
//
// **Dormant until configured**, exactly like SES and Stripe: with no base URL
// and token set, `isPipelineConfigured()` is false and the screen says so
// rather than failing at the first click. That is a cut-over switch, not
// unfinished work.
// ─────────────────────────────────────────────────────────────────────────────

const BASE_ENV = "PIPELINE_URL";
const TOKEN_ENV = "PIPELINE_TOKEN";
/** The app's view of the volume the pipeline container calls /work. */
const WORK_ENV = "PIPELINE_WORK_DIR";

/** Long enough for a slow stage to be ACCEPTED; the work itself is async. */
const REQUEST_TIMEOUT_MS = 30_000;

export function isPipelineConfigured(): boolean {
  return Boolean(env(BASE_ENV) && env(TOKEN_ENV) && env(WORK_ENV));
}

/**
 * Where this build's directory is, as the APP sees it.
 *
 * 🛑 The same volume is mounted into both containers, which is what lets the
 * app hand the uploaded PDF over and read the finished folder back with
 * `readIssueFolder()` — the importer that already exists, unchanged. The two
 * containers may mount it at different paths, so this is configured rather
 * than assumed to be the pipeline's `/work`.
 */
export function buildWorkDir(buildId: string): string {
  const root = env(WORK_ENV);
  if (!root) throw new ServiceError("invalid", "The journal pipeline is not configured on this deployment.");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(buildId)) {
    // The id becomes a path. It is ours (a uuid), but validating it here means
    // a future caller cannot make it a traversal.
    throw new ServiceError("invalid", "Bad build id.");
  }
  return `${root.replace(/\/+$/, "")}/${buildId}`;
}

function baseUrl(): string {
  const raw = env(BASE_ENV);
  if (!raw) throw new ServiceError("invalid", "The journal pipeline is not configured on this deployment.");
  return raw.replace(/\/+$/, "");
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const token = env(TOKEN_ENV);
  if (!token) throw new ServiceError("invalid", "The journal pipeline is not configured on this deployment.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(`${baseUrl()}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
  } catch (e) {
    // 🛑 Never let the reason leak as a raw fetch error. "fetch failed" on an
    // admin screen tells the office nothing they can act on, and the useful
    // detail (a hostname on the internal network) is not theirs to see.
    const reason = e instanceof Error && e.name === "AbortError" ? "did not answer in time" : "could not be reached";
    throw new ServiceError("invalid", `The journal pipeline ${reason}. It may be starting up — try again in a moment.`);
  } finally {
    clearTimeout(timer);
  }
}

async function parse<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const detail = (body as { error?: string } | null)?.error;
    throw new ServiceError("invalid", detail ? `${what}: ${detail}` : `${what} failed (${res.status}).`);
  }
  return body as T;
}

/**
 * The validator's words, without the container's paths.
 *
 * `validate_toc.py` prefixes each line with the file it was given, which on the
 * server is `/work/<uuid>/output/37.2/toc.candidate.json` — a path inside
 * another container, meaningless to the office and not theirs to see. The part
 * that matters ("article[17]: book review missing book_title") is what is left.
 */
export function tidyValidatorOutput(detail: string | undefined): string {
  if (!detail) return "";
  return detail
    .split("\n")
    .map((line) => line.replace(/^ERROR:\s*/, "").replace(/^\S*toc(?:\.candidate)?\.json:\s*/, ""))
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

export type PipelineStageStatus = {
  state: "running" | "ok" | "failed";
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  log?: string;
};

export type PipelineBuildStatus = {
  buildId: string;
  volume?: string | null;
  current?: string | null;
  stages: Record<string, PipelineStageStatus>;
};

/**
 * Ask the pipeline to create this build's directory, before we write into it.
 *
 * The order is not load-bearing: the app image and the pipeline run as the
 * SAME uid, 10001 (see Dockerfile), so either container could create it and
 * both can write. It stays this way round because it costs nothing and it is
 * the pipeline's own layout: `prepare` makes input/ and output/ the way its
 * stages expect.
 */
export async function prepareBuild(buildId: string): Promise<void> {
  const res = await call(`/builds/${encodeURIComponent(buildId)}/prepare`, { method: "POST" });
  await parse(res, "Preparing the build directory");
}

/** Ask the pipeline to run a stage. Returns as soon as it has been accepted. */
export async function startStage(buildId: string, stage: BuildStage): Promise<void> {
  if (!BUILD_STAGES.includes(stage)) throw new ServiceError("invalid", `Unknown stage: ${stage}`);
  const res = await call(`/builds/${encodeURIComponent(buildId)}/stages/${encodeURIComponent(stage)}`, { method: "POST" });
  await parse(res, `Starting the ${stage} stage`);
}

export async function buildStatus(buildId: string): Promise<PipelineBuildStatus> {
  const res = await call(`/builds/${encodeURIComponent(buildId)}`, { method: "GET" });
  return parse(res, "Reading the build status");
}

export async function readToc(buildId: string): Promise<unknown> {
  const res = await call(`/builds/${encodeURIComponent(buildId)}/toc`, { method: "GET" });
  if (res.status === 404) return null;
  return parse(res, "Reading the contents");
}

/**
 * Replace the contents.
 *
 * The pipeline validates with the REAL `validate_toc.py` — the validator the
 * stages obey — and refuses with 422 and the validator's own words if it is
 * wrong. Reimplementing those rules in TypeScript would give two validators
 * that can disagree, and the one that matters is the one the stages read.
 */
export async function writeToc(buildId: string, toc: unknown): Promise<void> {
  const res = await call(`/builds/${encodeURIComponent(buildId)}/toc`, {
    method: "PUT",
    body: JSON.stringify(toc),
  });
  if (res.status === 422) {
    const body = (await res.json().catch(() => null)) as { detail?: string } | null;
    throw new ServiceError("invalid", tidyValidatorOutput(body?.detail) || "Those contents are not valid.");
  }
  await parse(res, "Saving the contents");
}

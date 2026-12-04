import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { APIRoute } from "astro";

import { makeZip, type ZipEntry } from "../../../../../lib/zip.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { getIssueBuild } from "../../../../../services/journal-issue-build.js";
import { buildWorkDir } from "../../../../../services/pipeline-client.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// 🛑 THE ESCAPE HATCH. A build that goes wrong must never trap an issue inside
// the server: this hands back the whole working folder so a developer picks it
// up on a laptop and finishes with the exact commands in
// scripts/pipeline/README.md, publishing with `import-issue.ts`.
//
// It is a DIAGNOSTIC, not a way in. There is deliberately no matching upload:
// a screen that takes a folder only somebody with a checkout and a virtualenv
// can produce would look like a feature while changing nothing about who can
// publish an issue. It is "upload a PDF" or nothing.
//
// Available at ANY stage, including after a failure — a failed build is exactly
// when somebody needs the files, and offering it only on success would be
// offering it only when it is not needed.
export const prerender = false;

/**
 * 🛑 THIS IS HELD IN MEMORY TWICE, so the cap is a memory budget rather than a
 * file-size limit. `walk()` reads every file into an array and `makeZip` then
 * builds the whole archive as a second buffer — so the peak is about double
 * this number, in the app process, on a box with ~1.8 GB free.
 *
 * A real working folder is ~30 MB (measured on issue 37.2), so 120 leaves ample
 * room while keeping the worst case around 240 MB. If it ever needs to be
 * bigger, stream it with lib/zip.ts's ZipWriter the way the journal archive build
 * does — do not simply raise this.
 */
const MAX_TOTAL_BYTES = 120 * 1024 * 1024;

/** Intermediates the pipeline writes and nothing downstream reads. */
const SKIP = /\.(raw|post)\.html$/;

async function walk(root: string, dir: string, out: ZipEntry[], budget: { left: number }): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(root, full, out, budget);
      continue;
    }
    if (!entry.isFile() || SKIP.test(entry.name)) continue;
    const info = await stat(full);
    budget.left -= info.size;
    if (budget.left < 0) throw new Error("That working folder is too large to download.");
    out.push({ path: relative(root, full).split(sep).join("/"), data: new Uint8Array(await readFile(full)) });
  }
}

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const build = await getIssueBuild(locals.actor, params.id!);
  const dir = buildWorkDir(build.id);

  const entries: ZipEntry[] = [];
  try {
    await walk(dir, dir, entries, { left: MAX_TOTAL_BYTES });
  } catch (e) {
    const why =
      e instanceof Error && e.message.includes("too large")
        ? "That working folder is too large to download here — take it off the box with scp instead."
        : "That build's working folder is no longer on disk — it may have been swept.";
    return Response.json({ error: why }, { status: 410 });
  }
  if (!entries.length) {
    return Response.json({ error: "That build's working folder is empty or already swept." }, { status: 410 });
  }

  // Named for the issue where we know it, so a folder on somebody's laptop says
  // what it is without being opened.
  const name = `harbour-issue-${build.volume ?? build.id}.zip`;
  const zip = await makeZip(entries, build.createdAt);
  return new Response(zip as unknown as BodyInit, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", name),
      "Content-Length": String(zip.byteLength),
    },
  });
});

import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { Actor } from "./authz.js";
import { discardIssueBuild, markDeriving, startIssueBuild, type IssueBuild } from "./journal-issue-build.js";
import { buildWorkDir, prepareBuild, startStage } from "./pipeline-client.js";

/** Publishing an issue, its first step: the PDF into a new build and its
 *  contents read. The screen's (api/journal/issue-builds) and an agent's
 *  (services/agent-uploads.ts); apart from journal-issue-build.ts because the
 *  pipeline client imports that one. */
export async function startIssueBuildFromPdf(actor: Actor, file: { name: string; bytes: Uint8Array }): Promise<IssueBuild> {
  // The row first: it enforces one-at-a-time and gives us the id the working
  // directory is named for, so a directory on the box traces back to a row.
  const build = await startIssueBuild(actor, { sourceFilename: file.name });

  // The pipeline creates the directory, not us — see prepareBuild().
  // 🛑 EVERYTHING AFTER THE ROW EXISTS MUST CLEAN UP AFTER ITSELF. The row is
  // what enforces one-at-a-time, so a build that dies between "row created" and
  // "PDF written" would leave an `uploaded` row that blocks EVERY future upload
  // with "Another issue is being published", for ever, with nothing on screen
  // to discard.
  try {
    await prepareBuild(build.id);

    // 🛑 basename(), because `file.name` IS ATTACKER-CONTROLLED. A multipart part
    // named "../../../../app/dist/server/entry.mjs" is returned verbatim by both
    // Bun's and Node's parsers, and join() resolves the traversal — so without
    // this, any staff account holding journal:write could write up to 100 MB of
    // chosen bytes anywhere this container can reach, including its own bundle
    // and the public galley store. startIssueBuild's `.pdf` check does not help,
    // since "../../x.pdf" passes it.
    const safeName = basename(file.name).replace(/^\.+/, "") || "issue.pdf";
    const dir = join(buildWorkDir(build.id), "input");
    await writeFile(join(dir, safeName), Buffer.from(file.bytes));

    // Read the contents straight away: it is quick, and the office has nothing
    // to look at until it has run.
    await startStage(build.id, "derive");
    await markDeriving(build.id);
  } catch (e) {
    await discardIssueBuild(actor, build.id).catch(() => {});
    throw e;
  }
  return build;
}

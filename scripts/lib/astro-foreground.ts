/**
 * KEEP `astro dev` AND `astro preview` IN THE FOREGROUND, WHOEVER STARTS THEM.
 *
 * Astro 7 backgrounds both commands when it thinks an AI agent ran them: the
 * CLI checks `!process.env.ASTRO_DEV_BACKGROUND && isRunByAgent()` (and the
 * same with ASTRO_PREVIEW_BACKGROUND for preview), and isRunByAgent() is the
 * `am-i-vibing` package, whose rule for Claude Code is the env var CLAUDECODE.
 * When it fires, the command starts a detached server, prints its URL and
 * exits 0 within seconds, leaving the server running under launchd (ppid 1).
 *
 * That breaks everything that supervises a server by its process:
 *   - `bun run slot -- bun run dev` would let go of its heavy-slot place in a
 *     second while the server kept running, outside the slot's accounting and
 *     outside the process-group cleanup (scripts/dev/heavy-slot.ts);
 *   - Playwright's webServer reads the exit as the server dying;
 *   - `preview_start` (.claude/launch.json runs `bun run dev`) the same.
 *
 * 🛑 THE CHECK IS FOR PRESENCE, NOT TRUTHINESS. Any non-empty value turns the
 * detection off, so "0" means "keep it in the foreground", however it reads.
 * Astro's own background launcher sets it to "1" on the child it spawns, which
 * is how that child knows to serve rather than background itself again. The one
 * side effect: the lock file (`.astro/dev.json`) records `"background": true`,
 * which only `astro dev status` shows. An explicit `--background` flag still
 * backgrounds. tests/unit/astro-foreground.test.ts fails if an Astro upgrade
 * changes the check, and if a package.json script starts either server without
 * the variable.
 *
 * Set in three places, so no path depends on another: the package.json
 * scripts (`dev`, `dev:clean`, `preview`), the slot runner's child environment
 * (`bun run slot -- <anything>`), and every server a script here spawns itself
 * (preview-local.ts, playwright.config.ts).
 */

/** The variables, and the value that keeps each server in the foreground. */
export const ASTRO_FOREGROUND = {
  ASTRO_DEV_BACKGROUND: "0",
  ASTRO_PREVIEW_BACKGROUND: "0",
} as const;

/**
 * `env` with both variables set, for a child process. A value already there
 * is kept (any non-empty one already means foreground); an empty one is not a
 * value to Astro, so it is replaced. Pure: returns a new object.
 */
export function withAstroForeground<T extends Readonly<Record<string, string | undefined>>>(env: T): T & Record<keyof typeof ASTRO_FOREGROUND, string> {
  const out: Record<string, string | undefined> = { ...env };
  for (const [name, value] of Object.entries(ASTRO_FOREGROUND)) {
    if (!out[name]) out[name] = value;
  }
  return out as T & Record<keyof typeof ASTRO_FOREGROUND, string>;
}

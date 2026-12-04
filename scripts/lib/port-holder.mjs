// @ts-check
/**
 * WHO HOLDS A TCP PORT: each process listening on it, its command, and the
 * directory it works in.
 *
 * For the two places a taken DEV_PORT must be NAMED, not just noticed:
 *   - the dev server's own refusal. astro.config.mjs sets `strictPort`, so a
 *     taken port stops `astro dev` instead of moving it to the next free one,
 *     where `dev:ready` and every shoot would go on talking to whatever holds
 *     the real port;
 *   - `bun run dev:ready`, which must not call another checkout's server this
 *     one's just because something answers on the port.
 *
 * Plain .mjs so astro.config.mjs can import it under any loader. lsof.mjs
 * (which a hung network mount cannot hang) and `ps` only.
 * When it cannot ask, it says so, never "nothing listens".
 */
import { execFileSync } from "node:child_process";

import { askLsof, tcpListeners } from "./lsof.mjs";

/** @typedef {{ readonly pid: number, readonly command: string, readonly cwd: string | null }} PortHolder */

/** stdout of a command, or what it printed before failing. Empty when it
 *  could not run at all. */
function out(/** @type {string} */ cmd, /** @type {string[]} */ args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 });
  } catch (err) {
    const stdout = /** @type {{ stdout?: unknown }} */ (err).stdout;
    return typeof stdout === "string" ? stdout : "";
  }
}

/** The pids in `lsof -t` output, each once, in order. Pure. */
export function parsePids(/** @type {string} */ text) {
  const pids = text
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(pids)];
}

/** The first name (`n` line) in `lsof -F n` output, or null. Pure. */
export function parseLsofName(/** @type {string} */ text) {
  const line = text.split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

/**
 * Is `cwd` inside the checkout at `dir`? Not when it is in a worktree nested
 * under it: the primary checkout holds the pool's at `.claude/worktrees/`.
 * Pure.
 * @param {string} cwd
 * @param {string} dir
 */
export function workingIn(cwd, dir) {
  const nested = `${dir}/.claude/worktrees/`;
  return (cwd === dir || cwd.startsWith(`${dir}/`)) && !cwd.startsWith(nested);
}

/**
 * The holder that makes the port another checkout's, or null: when nothing
 * holds it, when one holder works in `dir`, or when no holder's directory
 * could be read (cannot tell, so not foreign). Pure.
 * @param {readonly PortHolder[]} holders
 * @param {string} dir
 * @returns {PortHolder | null}
 */
export function foreignHolder(holders, dir) {
  if (holders.length === 0) return null;
  if (holders.some((h) => h.cwd === null || workingIn(h.cwd, dir))) return null;
  return holders[0] ?? null;
}

/** The line for a taken port when its holder could not be asked. Pure. */
export const unaskedLine = (/** @type {number} */ port, /** @type {string} */ why) =>
  `port ${port} is taken; could not ask who holds it (${why})`;

/**
 * One line naming who holds `port`. Pure.
 * @param {number} port
 * @param {PortHolder | null | undefined} holder
 */
export function describeHolder(port, holder) {
  if (!holder) return `port ${port} is taken, by a process lsof cannot name`;
  const command = holder.command ? ` (${holder.command.slice(0, 100)})` : "";
  return `port ${port} is held by pid ${holder.pid}${command}, working in ${holder.cwd ?? "a directory lsof cannot read"}`;
}

/**
 * Every process LISTENing on TCP `port`, with its command and working
 * directory (null where lsof could not read it). Empty when nothing listens;
 * `{ unasked }` when lsof could not be asked, so a caller never reads a hung
 * lsof as a free port.
 * @param {number} port
 * @returns {{ readonly holders: PortHolder[] } | { readonly unasked: string }}
 */
export function portHolders(port) {
  const listening = tcpListeners(port);
  if (!listening.ok) return { unasked: listening.why };
  return {
    holders: listening.listeners.map(({ pid }) => {
      const cwd = askLsof(["-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
      return {
        pid,
        command: out("ps", ["-o", "args=", "-p", String(pid)]).trim(),
        cwd: cwd.ok ? parseLsofName(cwd.stdout) : null,
      };
    }),
  };
}

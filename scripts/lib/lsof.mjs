// @ts-check
/**
 * WHO LISTENS ON A PORT, AND WHERE A PROCESS WORKS, without a hung network
 * mount making the answer a lie.
 *
 * While a Time Machine backup to an SMB share runs, a process stuck in the
 * kernel on that share (seen: a `bfs` walking `/`) makes any lsof that
 * examines every process block in uninterruptible sleep, `-b` or not, where
 * SIGKILL cannot reach it (4 Nov). An empty stdout from the killed call then
 * read as "nothing listens". So:
 *   - which pid listens on a port comes from `netstat -anv` on the Mac, which
 *     reads the kernel's socket table and opens no process at all. But
 *     macOS 27 hands an EMPTY table, exit 0, to a netstat with an ad-hoc
 *     signed ancestor (Homebrew's node and python; bun is Developer ID
 *     signed): netstat always prints its headers, so no output at all is
 *     "could not ask", and lsof is asked instead (it sees this user's
 *     processes only). Elsewhere it is lsof (Linux has no such hang, and the
 *     CI image reads /proc);
 *   - lsof is asked about named pids only (`-p`), with `-b` (avoid kernel
 *     calls that might block) and `-w` (no warnings);
 *   - every call stops after a few seconds and says so: `{ ok: false }` is
 *     "could not ask", never an answer.
 *
 * Plain .mjs so astro.config.mjs can reach it (through port-holder.mjs) under
 * any loader.
 */
import { spawnSync } from "node:child_process";
import process from "node:process";

/** Long enough for a full `-u` scan on a busy machine; a port lookup takes ~0.1 s. */
export const LSOF_TIMEOUT_MS = 5_000;

/** @typedef {{ readonly ok: true, readonly stdout: string } | { readonly ok: false, readonly why: string }} LsofAnswer */

/**
 * Read one `spawnSync` result. lsof exits 1 when a selection matched nothing
 * (or a named pid has gone), with whatever it did find on stdout: an answer.
 * A timeout, a signal or no lsof at all is not. Pure.
 * @param {{ error?: Error, status: number | null, signal: NodeJS.Signals | null, stdout?: string | null }} r
 * @param {number} timeoutMs
 * @returns {LsofAnswer}
 */
export function readLsof(r, timeoutMs) {
  const code = /** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code;
  if (code === "ETIMEDOUT" || r.signal) return { ok: false, why: `lsof did not answer in ${timeoutMs / 1000} s` };
  if (code === "ENOENT") return { ok: false, why: "lsof is not installed" };
  if (r.error) return { ok: false, why: `lsof could not run: ${r.error.message}` };
  if (r.status !== 0 && r.status !== 1) return { ok: false, why: `lsof exited ${r.status}` };
  return { ok: true, stdout: r.stdout ?? "" };
}

/**
 * `lsof -b -w <args>`, stopped after `timeoutMs`.
 * @param {readonly string[]} args
 * @param {number} [timeoutMs]
 * @returns {LsofAnswer}
 */
export function askLsof(args, timeoutMs = LSOF_TIMEOUT_MS) {
  const r = spawnSync("lsof", ["-b", "-w", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return readLsof(r, timeoutMs);
}

/** @typedef {{ readonly pid: number, readonly command: string }} Listener */

/**
 * The processes LISTENing on TCP `port` in `netstat -anv -p tcp` output, each
 * once, in order. A row is `tcp4 0 0 127.0.0.1.4556 *.* LISTEN <rxbytes>
 * <txbytes> <rhiwat> <shiwat> <process>:<pid> ...`; a process name can hold
 * spaces, so it runs from the eleventh column to the first `:<digits>`. Pure.
 * @param {string} text
 * @param {number} port
 * @returns {Listener[]}
 */
export function parseNetstatListeners(text, port) {
  /** @type {Listener[]} */
  const out = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0]?.startsWith("tcp") || cols[5] !== "LISTEN") continue;
    const local = cols[3] ?? "";
    if (local.slice(local.lastIndexOf(".") + 1) !== String(port)) continue;
    const end = cols.findIndex((c, i) => i >= 10 && /:\d+$/.test(c));
    if (end < 0) continue;
    const owner = cols.slice(10, end + 1).join(" ");
    const pid = Number(owner.slice(owner.lastIndexOf(":") + 1));
    if (pid > 0 && !out.some((l) => l.pid === pid)) out.push({ pid, command: owner.slice(0, owner.lastIndexOf(":")) });
  }
  return out;
}

/**
 * Read one `netstat -anv` run. No output at all is a netstat that was not
 * shown the socket table, never an idle machine. Pure.
 * @param {{ error?: Error, status: number | null, signal: NodeJS.Signals | null, stdout?: string | null }} r
 * @param {number} timeoutMs
 * @returns {LsofAnswer}
 */
export function readNetstat(r, timeoutMs) {
  const code = /** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code;
  if (code === "ETIMEDOUT" || r.signal) return { ok: false, why: `netstat did not answer in ${timeoutMs / 1000} s` };
  if (r.error || r.status !== 0) return { ok: false, why: `netstat could not run${r.error ? `: ${r.error.message}` : ` (exit ${r.status})`}` };
  if (!r.stdout?.trim()) return { ok: false, why: "netstat printed nothing" };
  return { ok: true, stdout: r.stdout };
}

/**
 * Every process LISTENing on TCP `port`, or `{ ok: false }` when that could
 * not be asked. The command is the kernel's short name (`bun`, `node`).
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {{ readonly ok: true, readonly listeners: Listener[] } | { readonly ok: false, readonly why: string }}
 */
export function tcpListeners(port, timeoutMs = LSOF_TIMEOUT_MS) {
  /** Why netstat could not be asked, on a Mac. */
  let netstatWhy = "";
  if (process.platform === "darwin") {
    const r = readNetstat(spawnSync("netstat", ["-anv", "-p", "tcp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, killSignal: "SIGKILL" }), timeoutMs);
    if (r.ok) return { ok: true, listeners: parseNetstatListeners(r.stdout, port) };
    netstatWhy = `${r.why}; `;
  }
  const r = askLsof(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], timeoutMs);
  if (!r.ok) return { ok: false, why: netstatWhy + r.why };
  /** @type {Listener[]} */
  const listeners = [];
  let pid = 0;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c") && pid > 0 && !listeners.some((l) => l.pid === pid)) listeners.push({ pid, command: line.slice(1) });
  }
  return { ok: true, listeners };
}

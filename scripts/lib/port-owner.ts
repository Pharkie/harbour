/**
 * WHO IS LISTENING ON A TCP PORT: pid and command name, read from the OS.
 *
 * macOS asks `netstat -anv`, or lsof where netstat is blind (scripts/lib/lsof.mjs). Linux reads /proc directly, because the Playwright image
 * CI runs in has no lsof, ss, netstat or fuser: a listening row in
 * /proc/net/tcp{,6} gives the socket's inode, the process holding
 * `socket:[inode]` in /proc/<pid>/fd owns it, and its argv[0] names it. Not
 * /proc/<pid>/comm: Node renames its main thread, so comm reads "MainThread".
 *
 * Returns null when the answer cannot be read. The caller decides what that
 * means; scripts/dev/bun-runtime-smoke.ts fails on it, never passes.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

import { tcpListeners } from "./lsof.mjs";

export type PortOwner = { pid: number; command: string };

const TCP_LISTEN = "0A";

/** Inodes of the sockets LISTENING on `port` in one /proc/net/tcp or tcp6 file.
 *  Rows look like `0: 0100007F:1F90 00000000:0000 0A ... <uid> <timeout> <inode>`:
 *  the local address's port is hex after the colon, column 4 is the state. */
export function listeningInodes(procNetTcp: string, port: number): string[] {
  const inodes: string[] = [];
  for (const line of procNetTcp.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const local = cols[1]!;
    const localPort = Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16);
    if (localPort === port && cols[3] === TCP_LISTEN && cols[9] !== "0") inodes.push(cols[9]!);
  }
  return inodes;
}

function linuxOwner(port: number): PortOwner | null {
  const inodes = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      for (const inode of listeningInodes(readFileSync(file, "utf8"), port)) inodes.add(inode);
    } catch {
      // tcp6 is absent on a kernel without IPv6; the other file still answers.
    }
  }
  if (inodes.size === 0) return null;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue; // another user's process, or gone since the listing
    }
    for (const fd of fds) {
      let link: string;
      try {
        link = readlinkSync(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      if (inode && inodes.has(inode)) {
        try {
          const argv0 = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0")[0] ?? "";
          return { pid: Number(entry), command: argv0.slice(argv0.lastIndexOf("/") + 1) };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function lsofOwner(port: number): PortOwner | null {
  // netstat on the Mac, else lsof (lsof.mjs).
  const r = tcpListeners(port);
  return r.ok ? (r.listeners[0] ?? null) : null;
}

export function portOwner(port: number): PortOwner | null {
  return process.platform === "linux" ? linuxOwner(port) : lsofOwner(port);
}

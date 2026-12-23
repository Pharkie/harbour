import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import astroConfig from "../../astro.config.mjs";
import { parseNetstatListeners, readLsof, readNetstat, tcpListeners } from "../../scripts/lib/lsof.mjs";
import { describeHolder, foreignHolder, parseLsofName, parsePids, portHolders, unaskedLine, workingIn, type PortHolder } from "../../scripts/lib/port-holder.mjs";

/**
 * Who holds a port (scripts/lib/port-holder.mjs), and the two places that
 * must name it: the dev server, which takes its port or none
 * (astro.config.mjs), and `dev:ready`, which must not call another
 * checkout's server this one's.
 */
const PRIMARY = "/r";
const POOL = "/r/.claude/worktrees/pool-2";
const holder = (cwd: string | null, pid = 501): PortHolder => ({ pid, command: "node /r/node_modules/.bin/astro dev", cwd });

describe("reading lsof", () => {
  it("takes each pid once, in order, from `lsof -t`", () => {
    expect(parsePids("812\n812\n90\n\n")).toEqual([812, 90]);
    expect(parsePids("")).toEqual([]);
  });

  it("takes the directory from `lsof -F n`", () => {
    expect(parseLsofName("p812\nfcwd\nn/r/.claude/worktrees/pool-2\n")).toBe(POOL);
    expect(parseLsofName("")).toBeNull();
  });
});

describe("asking lsof (scripts/lib/lsof.mjs)", () => {
  const ran = (over: Partial<Parameters<typeof readLsof>[0]>) => readLsof({ status: 0, signal: null, stdout: "", ...over }, 5_000);

  it("takes what lsof printed as the answer, a non-matching exit 1 included", () => {
    expect(ran({ stdout: "812\n" })).toEqual({ ok: true, stdout: "812\n" });
    expect(ran({ status: 1 })).toEqual({ ok: true, stdout: "" });
  });

  it("🛑 never reads an lsof that hung on a network mount as an empty port", () => {
    const timedOut = Object.assign(new Error("spawnSync lsof ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(ran({ error: timedOut, status: null, signal: "SIGKILL", stdout: "" })).toEqual({ ok: false, why: "lsof did not answer in 5 s" });
    expect(ran({ error: Object.assign(new Error("spawnSync lsof ENOENT"), { code: "ENOENT" }), status: null })).toEqual({ ok: false, why: "lsof is not installed" });
    expect(ran({ status: 2 })).toEqual({ ok: false, why: "lsof exited 2" });
  });

  it("🛑 never reads a netstat that printed nothing as an empty port", () => {
    expect(readNetstat({ status: 0, signal: null, stdout: "" }, 5_000)).toEqual({ ok: false, why: "netstat printed nothing" });
    expect(readNetstat({ status: 0, signal: null, stdout: "Active Internet connections\n" }, 5_000).ok).toBe(true);
  });

  describe.runIf(process.platform === "darwin")("on a Mac where netstat is blind", () => {
    /** `tcpListeners` with a silent netstat and the given lsof first on PATH. */
    function withLsof(script: string) {
      const bin = mkdtempSync(join(tmpdir(), "blind-netstat-"));
      const path = process.env.PATH;
      try {
        for (const [name, body] of [["netstat", "exit 0"], ["lsof", script]] as const) {
          writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
          chmodSync(join(bin, name), 0o755);
        }
        process.env.PATH = bin;
        return tcpListeners(4556);
      } finally {
        process.env.PATH = path;
        rmSync(bin, { recursive: true, force: true });
      }
    }

    it("asks lsof instead", () => {
      expect(withLsof("printf 'p812\\ncnode\\n'")).toEqual({ ok: true, listeners: [{ pid: 812, command: "node" }] });
    });

    it("🛑 says it could not tell when lsof cannot answer either", () => {
      expect(withLsof("exit 2")).toEqual({ ok: false, why: "netstat printed nothing; lsof exited 2" });
    });
  });

  it("names a taken port it could not ask about", () => {
    expect(unaskedLine(4556, "netstat did not answer in 5 s")).toBe("port 4556 is taken; could not ask who holds it (netstat did not answer in 5 s)");
  });

  it("reads the Mac's listeners from `netstat -anv`, which opens no process a hung mount could block", () => {
    // Rows as printed on 4 Nov, one with a space in its process name.
    const rows = [
      "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state  options",
      "tcp6       0      0  ::1.4556               *.*                    LISTEN                 0            0  131072  131072             node:49047  00100 00000106",
      "tcp4       0      0  127.0.0.1.4556         *.*                    LISTEN                 0            0  131072  131072             node:49047  00100 00000006",
      "tcp4       0      0  127.0.0.1.14556        *.*                    LISTEN                 0            0  131072  131072              bun:49142  00100 00000006",
      "tcp4       0      0  127.0.0.1.4556         127.0.0.1.50122        ESTABLISHED          270         2654  296876  132104              bun:49143  00102 00000008",
      "tcp4       0      0  *.4557                 *.*                    LISTEN                 0            0  131072  131072  Google Chrome H:812  00100 00000006",
    ].join("\n");
    expect(parseNetstatListeners(rows, 4556)).toEqual([{ pid: 49047, command: "node" }]);
    expect(parseNetstatListeners(rows, 4557)).toEqual([{ pid: 812, command: "Google Chrome H" }]);
    expect(parseNetstatListeners(rows, 9000)).toEqual([]);
  });
});

describe("whose server answers", () => {
  it("is this checkout's when its holder works in it, a subdirectory included", () => {
    expect(workingIn(POOL, POOL)).toBe(true);
    expect(workingIn(`${POOL}/src`, POOL)).toBe(true);
    expect(workingIn("/r/.claude/worktrees/pool-20", POOL)).toBe(false);
  });

  it("🛑 is not the primary's when it works in a pool checkout nested under the primary", () => {
    expect(workingIn(POOL, PRIMARY)).toBe(false);
    expect(workingIn("/r/scripts", PRIMARY)).toBe(true);
  });

  it("is another checkout's only when every holder works elsewhere, and never when lsof cannot read one", () => {
    expect(foreignHolder([], POOL)).toBeNull();
    expect(foreignHolder([holder(POOL)], POOL)).toBeNull();
    expect(foreignHolder([holder("/r/.claude/worktrees/pool-3", 7), holder(POOL)], POOL)).toBeNull();
    expect(foreignHolder([holder(null)], POOL)).toBeNull();
    expect(foreignHolder([holder("/r/.claude/worktrees/pool-3", 7)], POOL)?.pid).toBe(7);
  });

  it("names the holder: pid, command and directory", () => {
    expect(describeHolder(4556, holder("/r/.claude/worktrees/pool-3", 7))).toBe(
      "port 4556 is held by pid 7 (node /r/node_modules/.bin/astro dev), working in /r/.claude/worktrees/pool-3",
    );
    expect(describeHolder(4556, undefined)).toBe("port 4556 is taken, by a process lsof cannot name");
  });
});

describe("against a real listener", () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("finds this process listening, with its working directory", { timeout: 30_000 }, () => {
    const answer = portHolders(port);
    expect(answer).toHaveProperty("holders");
    const found = "holders" in answer ? answer.holders : [];
    expect(found.map((h) => h.pid)).toContain(process.pid);
    expect(found.find((h) => h.pid === process.pid)?.cwd).toBe(process.cwd());
    expect(foreignHolder(found, process.cwd())).toBeNull();
  });

  it("🛑 the dev server takes its port or none, and names the holder when it cannot (astro.config.mjs)", { timeout: 30_000 }, () => {
    const vite = astroConfig.vite as unknown as { server?: { strictPort?: boolean }; plugins?: unknown[] };
    expect(vite.server?.strictPort).toBe(true);
    const plugin = (vite.plugins ?? []).find((p) => (p as { name?: string } | null)?.name === "harbour:name-the-port-holder") as
      | { configureServer: (server: unknown) => void }
      | undefined;
    expect(plugin, "the plugin that names the holder").toBeDefined();

    // What Vite hands the plugin, with the port held by this test.
    const httpServer = new EventEmitter();
    const logged: string[] = [];
    plugin!.configureServer({ config: { server: { port }, logger: { error: (m: string) => logged.push(m) } }, httpServer });
    httpServer.emit("error", Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }));
    expect(logged.join("\n")).toContain(`port ${port} is held by pid ${process.pid}`);
    expect(logged.join("\n")).toContain(`working in ${process.cwd()}`);

    // Any other error is not the plugin's to explain.
    httpServer.emit("error", Object.assign(new Error("listen EACCES"), { code: "EACCES" }));
    expect(logged).toHaveLength(1);
  });
});

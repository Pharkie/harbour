import { createServer } from "node:net";

/**
 * A port nothing is listening on, chosen by the OS: `listen(0)`, read the port,
 * close. For a server only its own caller needs to find, such as the gate's
 * Bun smoke run (scripts/dev/bun-runtime-smoke.ts).
 *
 * 🛑 NOT FOR A PORT ANYONE ELSE DERIVES. `scripts/dev/worktree-db.ts` hands
 * each checkout DEV_PORT and DEV_PORT+1 out of 4400-4799, so an offset from
 * DEV_PORT lands on a neighbour's dev server. The OS picks from its ephemeral
 * range instead (49152 and up on macOS, `net.inet.ip.portrange.first`), above
 * every port the allocator and the e2e shards use (tests/unit/free-port.test.ts).
 */
export function freePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error(`the OS gave no port on ${host}`))));
    });
  });
}

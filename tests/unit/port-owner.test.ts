import { describe, expect, it } from "vitest";

import { listeningInodes, portOwner } from "../../scripts/lib/port-owner.js";

// Rows captured from mcr.microsoft.com/playwright:v1.62.1-resolute, the image CI
// runs in, with node listening on 8123 (0x1FBB) over IPv6.
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:1FBB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2298991 1 000000000fd3b828 100 0 0 10 0
`;
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1FBB 00000000:0000 0A 00000000:00000000 00:00000000 00000000   501        0 4411 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1FBB 0100007F:C350 01 00000000:00000000 00:00000000 00000000   501        0 4412 1 0000000000000000 20 4 30 10 -1
   2: 0100007F:1FBC 00000000:0000 0A 00000000:00000000 00:00000000 00000000   501        0 4413 1 0000000000000000 100 0 0 10 0
   3: 0100007F:1FBB 0100007F:C351 06 00000000:00000000 03:00000F9A 00000000     0        0 0 3 0000000000000000
`;

describe("reading a port's owner from /proc/net/tcp", () => {
  it("finds the listening socket's inode in tcp6", () => {
    expect(listeningInodes(TCP6, 8123)).toEqual(["2298991"]);
  });

  it("takes only the LISTEN row for the port, not its connections or a neighbour", () => {
    expect(listeningInodes(TCP, 8123)).toEqual(["4411"]);
    expect(listeningInodes(TCP, 8124)).toEqual(["4413"]);
  });

  it("finds nothing when nothing listens on the port", () => {
    expect(listeningInodes(TCP, 9000)).toEqual([]);
    expect(listeningInodes("", 8123)).toEqual([]);
  });

  it("names this process as the owner of a port it listens on", async () => {
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      expect(portOwner(port)?.pid).toBe(process.pid);
    } finally {
      server.close();
    }
  });
});

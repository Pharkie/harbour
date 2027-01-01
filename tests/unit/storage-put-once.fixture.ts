/**
 * Run with `bun` by storage.test.ts: it is Bun's `fetch` that sends a PUT again
 * by itself, and vitest runs on Node. Prints what `putObjectOnce` answered and
 * how many PUTs reached a server that takes the body, drops the connection
 * without a reply, and answers any second send 429.
 */
import { createServer, type AddressInfo } from "node:net";

import { putObjectOnce } from "../../src/services/storage.js";

let puts = 0;
const server = createServer((socket) => {
  let got = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (chunk: Buffer) => {
    got = Buffer.concat([got, chunk]);
    const end = got.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = got.subarray(0, end).toString();
    if (got.length < end + 4 + Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0)) return;
    got = Buffer.alloc(0);
    if (head.startsWith("PUT") && ++puts === 1) return void socket.destroy();
    socket.write(`HTTP/1.1 ${head.startsWith("PUT") ? "429 Too Many Requests" : "200 OK"}\r\nContent-Length: 0\r\n\r\n`);
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const realFetch = globalThis.fetch;
globalThis.fetch = ((url: string, init?: RequestInit) => realFetch(String(url).replace(/^https:\/\/[^/]+/, origin), init)) as typeof fetch;
// Leaves a kept connection behind, for the PUT to land on.
await (await realFetch(`${origin}/warm`)).text();
const result = await putObjectOnce("k.pdf", new Uint8Array([1, 2, 3]), "application/pdf");
console.log(JSON.stringify({ result, puts }));
process.exit(0);

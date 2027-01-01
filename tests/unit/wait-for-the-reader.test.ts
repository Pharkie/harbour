import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";

import { expect, it } from "vitest";

import { waitForTheReader } from "../../scripts/lib/wait-for-the-reader.mjs";

const FILE = join(process.cwd(), "node_modules/astro/dist/core/app/node.js");
const plain = readFileSync(FILE, "utf8");
const changed = (waitForTheReader.transform as (code: string, id: string) => string)(plain, FILE);

/** The installed Astro's own writeResponse, out of its file. */
function writeResponseOf(code: string): (res: Response, to: ServerResponse) => Promise<void> {
  const [body] = /async function writeResponse\([\s\S]*?\n}\n/.exec(code)!;
  return new Function("Http2ServerResponse", "getAbortControllerCleanup", "createOutgoingHttpHeaders", `return ${body}`)(class {}, () => undefined, (h: Headers) => Object.fromEntries(h));
}

/** An answer of ten pieces to a visitor who has left before it starts: how many were read for them. */
async function readForNobody(code: string): Promise<number> {
  const writeResponse = writeResponseOf(code);
  let pieces = 0;
  let finished = () => {};
  const done = new Promise<void>((r) => (finished = r));
  const server = createServer(async (_, to) => {
    await new Promise((r) => (to.once("close", r), visitor.destroy())); // as they do while the first piece is read
    const body = new ReadableStream({ pull: (c) => (++pieces > 10 ? c.close() : c.enqueue(new Uint8Array(1000))) }, { highWaterMark: 0 });
    await writeResponse(new Response(body), to);
    finished();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const visitor = connect((server.address() as AddressInfo).port, "127.0.0.1", () => visitor.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
  visitor.on("error", () => {});
  await done;
  server.close();
  return pieces;
}

it("reads nothing for a visitor who left before the answer began", async () => {
  expect(await readForNobody(changed)).toBe(0);
  expect(await readForNobody(plain), "Astro does this itself now: take the change out").toBeGreaterThan(1);
});

it("adds no words to an answer that fails part way", async () => {
  const sent = async (code: string) => {
    const writeResponse = writeResponseOf(code);
    const server = createServer((_, to) => void writeResponse(new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("PIECE")), pull: (c) => new Promise((r) => setTimeout(r, 50)).then(() => c.error(new Error("gone"))) }, { highWaterMark: 0 })), to));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    let got = "";
    await new Promise<void>((r) => {
      const visitor = connect((server.address() as AddressInfo).port, "127.0.0.1", () => visitor.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
      visitor.on("data", (d) => (got += d)).on("error", () => {}).on("close", () => r());
    });
    server.close();
    return got;
  };
  expect(await sent(changed)).toMatch(/PIECE\r\n$/);
  expect(await sent(plain)).toContain("Internal server error");
});

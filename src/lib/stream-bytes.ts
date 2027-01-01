const PIECE = 64 * 1024;

/** Bytes already in memory, sent a piece at a time as the reader takes them. */
export function streamBytes(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array<ArrayBuffer>> {
  let sent = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (sent < bytes.byteLength) controller.enqueue(bytes.slice(sent, (sent += PIECE)));
      if (sent >= bytes.byteLength) controller.close();
    },
  }, { highWaterMark: 0 });
}

// Astro sends an answer's pieces as fast as they can be read. These make it send the
// next when the visitor's connection has room, notice a visitor who left before the
// first piece (their `close` has been and gone), and end an answer that fails part way
// without adding words to it: in the last bytes of a file they could pass for the rest.
//
// An Astro that words this differently fails the build. Drop all this once Astro's
// writeResponse does all three itself: take it out, build, and
// scripts/dev/bun-runtime-smoke.ts says whether it waits.
// tests/unit/wait-for-the-reader.test.ts has the other two.
// Nobody had reported it to Astro when this was written (January 2027).
/** @type {[string, string][]} */
const WAITS = [
  [
    "const reader = body.getReader();",
    `const reader = body.getReader();
		if (destination.destroyed) return await reader.cancel();`,
  ],
  [
    "destination.write(result.value);",
    `if (!destination.write(result.value)) await new Promise((resolve) => {
				const go = () => { destination.off("drain", go); destination.off("close", go); resolve(); };
				destination.on("drain", go);
				destination.on("close", go);
				if (destination.destroyed) go();
			});`,
  ],
  [
    `destination.write("Internal server error", () => {
			err instanceof Error ? destination.destroy(err) : destination.destroy();
		});`,
    "err instanceof Error ? destination.destroy(err) : destination.destroy();",
  ],
];
/** @type {import("vite").Plugin} */
export const waitForTheReader = {
  name: "harbour:wait-for-the-reader",
  transform(code, id) {
    if (!/[/]astro[/]dist[/]core[/]app[/]node[.]js/.test(id)) return;
    return WAITS.reduce((text, [from, to]) => {
      if (text.split(from).length !== 2) throw new Error(`${id} no longer has: ${from}`);
      return text.replace(from, () => to);
    }, code);
  },
};

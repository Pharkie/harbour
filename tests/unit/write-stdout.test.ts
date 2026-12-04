import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * journal-integrity-export.ts prints ~1,400 long lines and exits; piped over
 * ssh, an exit before stdout drained gave 937 of 1,439. The reader here waits
 * a second before reading, so the pipe fills and the writer has to wait.
 */
describe("writeStdout", () => {
  it("delivers every line to a slow pipe before process.exit", () => {
    const helper = join(import.meta.dirname, "../../scripts/lib/write-stdout.ts");
    const script = `import { writeStdout } from ${JSON.stringify(helper)};
const line = "x".repeat(1000);
let out = "";
for (let i = 0; i < 2000; i++) out += i + " " + line + "\\n";
await writeStdout(out);
process.exit(0);`;
    const count = execFileSync("sh", ["-c", `bun -e "$SCRIPT" | (sleep 1; wc -l)`], {
      encoding: "utf8",
      env: { ...process.env, SCRIPT: script },
    });
    expect(Number(count.trim())).toBe(2000);
  }, 20_000);
});

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// The live Dependabot configuration only proposes routine updates, at a rate
// one maintainer can keep up with. Anything that would widen what Dependabot
// may do (credentials, running a dependency's code, a flood of pull requests)
// is a decision, not an edit.

interface Update {
  "package-ecosystem": string;
  schedule: { interval: string };
  "open-pull-requests-limit": number;
  groups?: Record<string, unknown>;
  [key: string]: unknown;
}

const config = parse(readFileSync(join(process.cwd(), ".github/dependabot.yml"), "utf8")) as { updates: Update[]; [key: string]: unknown };

describe("Dependabot's configuration", () => {
  it("watches the packages weekly and grouped, the Docker base, the Compose images and the Actions monthly", () => {
    expect(config.updates.map((u) => [u["package-ecosystem"], u.schedule.interval])).toEqual([
      ["bun", "weekly"],
      ["github-actions", "monthly"],
      ["docker", "monthly"],
      ["docker-compose", "monthly"],
    ]);
    expect(Object.keys(config.updates[0]!.groups ?? {})).toEqual(["routine"]);
  });

  it("never proposes a major Postgres upgrade", () => {
    const compose = config.updates.find((u) => u["package-ecosystem"] === "docker-compose");
    expect(compose?.["ignore"]).toEqual([{ "dependency-name": "postgres", "update-types": ["version-update:semver-major"] }]);
  });

  it("keeps few pull requests open, holds no credentials and runs no dependency's code", () => {
    for (const u of config.updates) {
      expect(u["open-pull-requests-limit"], u["package-ecosystem"]).toBeLessThanOrEqual(3);
      expect(u["insecure-external-code-execution"]).toBeUndefined();
      expect(u["registries"]).toBeUndefined();
    }
    expect(config["registries"]).toBeUndefined();
  });
});

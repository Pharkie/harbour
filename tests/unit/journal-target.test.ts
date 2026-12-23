import { describe, expect, it } from "vitest";

import { isDevDatabase } from "../../scripts/lib/journal-target.js";

const DEV = "postgres://harbour@db.example.org:5432";

describe("which database db:repair-journal rewrites without --force", () => {
  it("takes this machine, with or without credentials", () => {
    expect(isDevDatabase("postgres://harbour:pw@localhost:5432/harbour", undefined)).toBe(true);
    expect(isDevDatabase("postgres://127.0.0.1/harbour", undefined)).toBe(true);
  });

  it("takes the dev server the environment names, on that port", () => {
    expect(isDevDatabase("postgres://harbour@db.example.org/harbour_wt_1", DEV)).toBe(true);
  });

  it.each([
    ["another host", "postgres://harbour@live.example.org/harbour", DEV],
    ["a tunnel on another local port when the dev server is named", "postgres://harbour@localhost:15432/harbour", DEV],
    ["a tunnel on the dev server's port, on this machine", "postgres://harbour@127.0.0.1:5432/harbour", DEV],
    ["another port on the dev host", "postgres://harbour@db.example.org:5433/harbour", DEV],
    ["a remote host with no opt-in", "postgres://harbour@db.example.org/harbour", undefined],
    ["the dev host only as the user name", "postgres://db.example.org@live.example.org/harbour", DEV],
    ["a local URL redirected by ?host=", "postgres://localhost/harbour?host=live.example.org", DEV],
    ["not a URL", "harbour", DEV],
  ])("refuses %s", (_name, url, server) => {
    expect(isDevDatabase(url, server)).toBe(false);
  });

  it("reads PGPORT when the URL has no port, as postgres.js does", () => {
    expect(isDevDatabase("postgres://harbour@db.example.org/harbour", DEV, "5433")).toBe(false);
    expect(isDevDatabase("postgres://harbour@db.example.org/harbour", "postgres://harbour@db.example.org:5433", "5433")).toBe(true);
  });

  it("takes a local server the environment names under either of its names", () => {
    expect(isDevDatabase("postgres://127.0.0.1:5432/harbour", "postgres://harbour@localhost:5432")).toBe(true);
    expect(isDevDatabase("postgres://localhost:15432/harbour", "postgres://harbour@localhost:5432")).toBe(false);
  });
});

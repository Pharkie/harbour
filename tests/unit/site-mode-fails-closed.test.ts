import { beforeEach, describe, expect, it, vi } from "vitest";

// 🛑 SIGNED-IN ONLY FAILS CLOSED (services/settings.ts `siteMode`). The read is
// the privacy gate in front of every page, so an error reading the setting
// must never answer "public": it answers the last mode read, and with none,
// Signed-in only.

const state: { rows: unknown[] | Error } = { rows: [] };

vi.mock("../../src/db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        limit: async () => {
          if (state.rows instanceof Error) throw state.rows;
          return state.rows;
        },
      }),
    }),
  },
}));

async function fresh() {
  vi.resetModules();
  return import("../../src/services/settings.js");
}

const row = (siteOffline: boolean, siteSignedInOnly: boolean) => [{ siteOffline, siteSignedInOnly }];

describe("siteMode when the setting cannot be read", () => {
  beforeEach(() => {
    state.rows = [];
  });

  it("answers Signed-in only when it has never read the setting", async () => {
    const { siteMode } = await fresh();
    state.rows = new Error("connection refused");
    expect(await siteMode()).toBe("signed_in_only");
  });

  it("answers the last mode it read, Public included", async () => {
    const { siteMode } = await fresh();
    state.rows = row(false, true);
    expect(await siteMode()).toBe("signed_in_only");
    state.rows = new Error("connection refused");
    expect(await siteMode()).toBe("signed_in_only");

    state.rows = row(false, false);
    expect(await siteMode()).toBe("public");
    state.rows = new Error("connection refused");
    expect(await siteMode()).toBe("public");
  });

  it("still lets the kill switch fail open", async () => {
    const { siteIsOffline } = await fresh();
    state.rows = new Error("connection refused");
    expect(await siteIsOffline()).toBe(false);
  });
});

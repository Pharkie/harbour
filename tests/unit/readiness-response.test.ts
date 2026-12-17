import { describe, expect, it, vi } from "vitest";

import { GET } from "../../src/pages/api/health.js";
import { pingDb } from "../../src/services/health.js";

vi.mock("../../src/services/health.js", () => ({ pingDb: vi.fn() }));

describe("public readiness response", () => {
  it.each([
    [true, 200, "ok"],
    [false, 503, "degraded"],
  ] as const)("pings the database and returns only the status for readiness %s (HTTP %i)", async (available, code, status) => {
    vi.mocked(pingDb).mockResolvedValueOnce(available);
    const response = await GET({} as Parameters<typeof GET>[0]);
    expect(response.status).toBe(code);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status });
  });
});

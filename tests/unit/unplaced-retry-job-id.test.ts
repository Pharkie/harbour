import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * WHAT `GET /api/reports/unplaced-addresses/retry?job=…` DOES WITH SOMETHING
 * THAT IS NOT A JOB ID.
 *
 * 🛑 IT NEVER REACHES THE DATABASE DRIVER. The POST on this route checks
 * `memberId` with `isUuid` — "so a malformed id is a 400, not a driver error
 * dressed as a 500", as its own comment says — and the GET checks `job` the
 * same way. A pg-boss job id is a uuid and the column is one, so an unchecked
 * `?job=abc` would come back as a 500 carrying
 * `invalid input syntax for type uuid: "abc"`, to anyone holding `people:read`:
 * an internal error page volunteering the schema, on a request that never had
 * to touch the database at all.
 *
 * `services/jobs.js` is mocked because the point is that it is NOT CALLED. A
 * test that let the real one run would need pg-boss and would be asserting on
 * Postgres's error text rather than on this route's decision.
 */

const placementRetryState = vi.fn(async () => "done" as const);
const enqueuePlacementRetry = vi.fn(async () => ({ jobId: "00000000-0000-0000-0000-00000000beef", queued: true }));
vi.mock("../../src/services/jobs.js", () => ({ placementRetryState, enqueuePlacementRetry }));
vi.mock("../../src/services/home-address.js", () => ({ retryHomePlacement: vi.fn() }));

const { GET } = await import("../../src/pages/api/reports/unplaced-addresses/retry.js");

/** A role that may poll. The poll asks Home address and phone, as the report
 *  does, which only the Membership secretary and the superadmin hold, so the
 *  reader is the Membership secretary. */
const READER = { id: "11111111-1111-1111-1111-111111111111", role: "registration_admin" };

const get = (query: string): Promise<Response> =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an APIRoute's context; the handler reads only `url` and `locals`.
  Promise.resolve(GET({ url: new URL(`https://harbour.example/api/reports/unplaced-addresses/retry${query}`), locals: { actor: READER } } as any) as Response | Promise<Response>);

beforeEach(() => placementRetryState.mockClear());

describe("the placement-retry poll's job id", () => {
  it("🛑 refuses a non-uuid with 400, and never asks the job store", async () => {
    for (const value of ["abc", "1", "not-a-uuid", "00000000-0000-0000-0000", "%27", "11111111-1111-1111-1111-111111111111x"]) {
      const res = await get(`?job=${value}`);
      expect(res.status, value).toBe(400);
      expect(await res.json(), value).toEqual({ error: "Which job?" });
    }
    expect(placementRetryState, "nothing reached the driver").not.toHaveBeenCalled();
  });

  it("still refuses a missing job id the way it always did", async () => {
    expect((await get("")).status).toBe(400);
    expect((await get("?job=")).status).toBe(400);
    expect(placementRetryState).not.toHaveBeenCalled();
  });

  it("asks the job store for a real id", async () => {
    const id = "9f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

    const res = await get(`?job=${id}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "done" });
    expect(placementRetryState).toHaveBeenCalledWith(id);
  });

  it("is still gated: a member cannot poll at all", async () => {
    const res = (await GET({
      url: new URL("https://harbour.example/api/reports/unplaced-addresses/retry?job=9f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"),
      locals: { actor: { id: READER.id, role: "member" } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
    } as any)) as Response;

    expect(res.status).toBe(403);
    expect(placementRetryState).not.toHaveBeenCalled();
  });
});

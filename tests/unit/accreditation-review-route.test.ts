import { describe, expect, it, vi } from "vitest";

/**
 * The renewal review route takes only the decisions the admin screen sends:
 * approve or query. Anything else (a "rejected" posted by hand would email the
 * member to resubmit a form they can no longer edit) is refused before the
 * service runs.
 */

const reviewSubmission = vi.fn(async (_a: unknown, _id: string, decision: string) => ({ status: decision, emailSubject: "s", emailed: true }));
vi.mock("../../src/services/accreditation.js", () => ({ reviewSubmission }));

const route = await import("../../src/pages/api/accreditation/[id]/review.js");
const post = (body: unknown) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
  route.POST({ params: { id: "s1" }, locals: { actor: null }, request: new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }) } as any) as Promise<Response>;

describe("POST /api/accreditation/[id]/review", () => {
  it.each(["rejected", "draft", "submitted", "confirmed", undefined])("refuses decision %s", async (decision) => {
    reviewSubmission.mockClear();
    expect((await post({ decision })).status).toBe(400);
    expect(reviewSubmission).not.toHaveBeenCalled();
  });

  it.each(["approved", "queried"])("passes %s to the service", async (decision) => {
    const res = await post({ decision, note: "n" });
    expect(res.status).toBe(200);
    expect(reviewSubmission).toHaveBeenLastCalledWith(null, "s1", decision, "n");
  });
});

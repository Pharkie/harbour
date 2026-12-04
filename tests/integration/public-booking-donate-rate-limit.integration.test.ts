import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// A signed-out booking and a signed-out gift are limited per address, like the
// other public forms. The counter is filled in advance rather than by ten real
// requests: the subject is the refusal, not the counting.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("rate limits on signed-out booking and donating (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let donateRoute: typeof import("../../src/pages/api/donate.js");
  const ip = "2001:db8:5eca::1";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
    donateRoute = await import("../../src/pages/api/donate.js");
  });

  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
  });

  const exhaust = (key: string) => db.insert(schema.rateLimits).values({ key, count: 10 });

  it("refuses an eleventh signed-out booking from one address and books nothing", async () => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Reading Heidegger Together", slug: `heidegger-${Date.now()}`, startsAt: new Date(Date.now() + 7 * 86_400_000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Free", pricePennies: 0, audience: "public", position: 0 });
    await exhaust(`book:${ip}`);

    const res = await bookRoute.POST({
      params: { id: ev!.id },
      request: new Request(`http://localhost/api/events/${ev!.id}/book`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ ticketLabel: "Free", attendeeName: "Ruth Calder", attendeeEmail: "ruth@example.org" }),
      }),
      locals: {},
      clientAddress: "127.0.0.1",
      redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ ok: false, reason: "rate_limited" });
    expect(await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev!.id))).toHaveLength(0);
  });

  it("sends an eleventh signed-out gift from one address back to the form", async () => {
    await exhaust(`donate:${ip}`);

    const res = await donateRoute.POST({
      request: new Request("http://localhost/api/donate", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
        body: new URLSearchParams({ fund: "general", amount: "25" }).toString(),
      }),
      locals: {},
      clientAddress: "127.0.0.1",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost/donate?donate=unavailable");
  });
});

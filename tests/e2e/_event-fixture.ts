import { expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test";

import { signInAsAdminApi } from "./_auth.js";

/**
 * A throwaway event, created and removed through the office's own routes.
 *
 * 🛑 A SPEC ARRANGES ITS OWN EVENT rather than asking `/api/events` what is
 * there and skipping when the answer does not suit: that is a claim about the
 * SEED, and Playwright exits 0 over a skip (tests/e2e/CLAUDE.md;
 * scripts/lib/e2e-skips.ts).
 *
 * 🛑 AND IT IS A CREATE-AND-DELETE, NOT A BORROW. A spec that books a place
 * reuses a draft by title instead (home.spec.ts's sold-out spec), because
 * `deleteEvent` refuses an event carrying a ticket row (services/events.ts) and
 * a soft-cancelled booking is still a row. Nothing here books a place, so these
 * fixtures go all the way back out.
 */
export type FixtureEvent = {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
};

export type FixtureTier = {
  label: string;
  pricePennies: number;
  audience?: "public" | "members";
  eligibility?: string | null;
  concession?: boolean;
  /** The type's own "At most N places"; absent is no limit. */
  maxPlaces?: number | null;
};

/**
 * A wall-clock London stamp, which is what `startsAtLocal` means
 * (services/events.ts → `londonLocalToUtc`).
 *
 * 🛑 NOT `toISOString().slice(0, 16)`. That is UTC, and for five months of the
 * year London is an hour ahead of it, so an event arranged "90 minutes from
 * now" would be stored an hour early.
 */
export function londonLocal(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const p = (t: string) => parts.find((x) => x.type === t)!.value;
  return `${p("year")}-${p("month")}-${p("day")}T${p("hour")}:${p("minute")}`;
}

/**
 * Create a fixture event and leave it in the state the caller asked for.
 *
 * `startsInMinutes` defaults to 90: far enough out to still be in the future
 * when the last assertion runs, near enough that a PUBLISHED fixture is the
 * SOONEST published event — the seed's are 49 days away — which is what
 * "the next event" on the homepage means.
 *
 * 🛑 PUBLISHING IS A SECOND REQUEST ON PURPOSE. `createEvent` strips
 * `published` off the body at run time as well as off the type — "this stops a
 * hand-written POST from publishing an event without ever passing the record's
 * Publish dialog" (services/events.ts) — so an event is born a draft whatever
 * this sends, and the arrangement has to go the way the office goes.
 */
export async function createFixtureEvent(
  api: APIRequestContext,
  origin: string,
  opts: {
    title: string;
    startsInMinutes?: number;
    durationMinutes?: number;
    published?: boolean;
    tiers?: FixtureTier[];
    capacity?: number | null;
    format?: string;
    location?: string;
    /** An event category slug, e.g. "conference". */
    category?: string;
  },
): Promise<FixtureEvent> {
  const headers = { origin };
  const made = await api.post("/api/events", { headers, data: { title: opts.title } });
  expect(made.ok(), `arrange: create the fixture event: ${made.status()} ${await made.text()}`).toBeTruthy();
  const { id } = (await made.json()) as { id: string };

  const startsAt = new Date(Date.now() + (opts.startsInMinutes ?? 90) * 60_000);
  const endsAt = new Date(startsAt.getTime() + (opts.durationMinutes ?? 90) * 60_000);
  const patched = await api.patch(`/api/events/${id}`, {
    headers,
    data: {
      startsAtLocal: londonLocal(startsAt),
      endsAtLocal: londonLocal(endsAt),
      format: opts.format ?? "online",
      location: opts.location ?? "Online",
      ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
      ...(opts.category ? { category: opts.category } : {}),
      ...(opts.tiers ? { tiers: opts.tiers } : {}),
      ...(opts.published ? { published: true } : {}),
    },
  });
  expect(patched.ok(), `arrange: set up the fixture event: ${patched.status()} ${await patched.text()}`).toBeTruthy();

  const { event } = (await patched.json()) as { event: { id: string; slug: string; title: string; published: boolean } };
  // Read back the one field the callers' preconditions actually rest on. An
  // arrangement that silently did nothing fails somewhere else entirely.
  expect(event.published, `the fixture event's published state`).toBe(Boolean(opts.published));
  expect(event.slug, "the fixture event's slug").toBeTruthy();

  return { id: event.id, slug: event.slug, title: event.title };
}

/**
 * Remove the fixture, and prove it went.
 *
 * 🛑 UNPUBLISH FIRST. `deleteEvent` answers a published event 409 ("Cancel it
 * instead, so anyone who booked is told", src/pages/api/events/[id].ts), so a
 * cleanup that went straight to DELETE would leave a live event on the public
 * site as the NEXT event for every later spec in the run.
 */
export async function deleteFixtureEvent(api: APIRequestContext, origin: string, id: string): Promise<void> {
  const headers = { origin };
  const unpublished = await api.patch(`/api/events/${id}`, { headers, data: { published: false } });
  expect(unpublished.ok(), `cleanup: unpublish the fixture event ${id}: ${unpublished.status()}`).toBeTruthy();

  const gone = await api.delete(`/api/events/${id}`, { headers });
  expect(gone.ok(), `cleanup: delete the fixture event ${id}: ${gone.status()} ${await gone.text()}`).toBeTruthy();
  expect((await api.get(`/api/events/${id}`)).status(), "the fixture event is gone").toBe(404);
}

/**
 * Run `fn` with an admin API context of its own, then dispose of it.
 *
 * 🛑 A SEPARATE CONTEXT, NOT `page.request`, FOR ANY SPEC WHOSE PAGE IS SIGNED
 * OUT OR SIGNED IN AS A MEMBER. `page.request` shares the page's cookie jar, so
 * arranging through it would sign the page in as an administrator — and the
 * specs this serves assert what a signed-out reader or a member sees, where an
 * admin session changes the answer. A context of its own also leaves the
 * caller's `request` fixture as it found it.
 */
export async function withAdminApi<T>(baseURL: string, fn: (api: APIRequestContext, origin: string) => Promise<T>): Promise<T> {
  const origin = new URL(baseURL).origin;
  const api = await playwrightRequest.newContext({ baseURL });
  try {
    await signInAsAdminApi(api, origin);
    return await fn(api, origin);
  } finally {
    await api.dispose();
  }
}

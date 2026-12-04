import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// module load, and defaults to the container's /data/uploads. Same guard as the
// event-pictures suite.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-event-cards-"));

const hasDb = await testDbAvailable();

/** A real image off disk. A hand-built PNG was refused by the decoder once, and
 *  the reality-check rule says take the artefact rather than the memory of one. */
const png = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));

/**
 * The page editor's "Events, as three cards" block, from the service down.
 *
 * A card needs one thing the events list has never carried — the promotional
 * picture — so this is its own query rather than an option on `nextEvents`,
 * and the things worth pinning are the ones a second query gets wrong: does it
 * resolve the picture, does it stay in date order, does it respect the count,
 * and does it show only what the public may see.
 */
describe.skipIf(!hasDb)("the events cards block (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let media: typeof import("../../src/services/site-media.js");

  const adminId = "00000000-0000-0000-0000-0000000000e1";
  const admin = { id: adminId, role: "superadmin" as const };
  const now = new Date("2026-09-01T09:00:00Z");
  const inDays = (n: number) => new Date(now.getTime() + n * 86400000);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    media = await import("../../src/services/site-media.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: adminId, email: "cards@example.com", firstName: "Cara", lastName: "Ards" });
  });

  const anEvent = async (title: string, startsAt: Date, opts: { published?: boolean; imageId?: string; category?: string } = {}) => {
    const [row] = await db
      .insert(schema.events)
      .values({
        title,
        slug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        startsAt,
        endsAt: new Date(startsAt.getTime() + 2 * 3600000),
        published: opts.published ?? true,
        ...(opts.imageId ? { imageId: opts.imageId } : {}),
        ...(opts.category ? { category: opts.category } : {}),
      })
      .returning({ id: schema.events.id });
    return row!.id;
  };

  it("hands the page a resolved picture, so a card needs no second lookup", async () => {
    const promo = await media.uploadPicture(admin, "events", { bytes: png(), mime: "image/png", filename: "promo.png", alt: "A hall of chairs" });
    await anEvent("Autumn webinar", inDays(3), { imageId: promo.id });

    const [card] = await events.upcomingEventCards(3, now);
    expect(card).toMatchObject({ title: "Autumn webinar", slug: "autumn-webinar" });
    // url, description and intrinsic size — everything an <img> needs.
    expect(card!.image).toMatchObject({ url: `/api/website/image/${promo.id}`, alt: "A hall of chairs" });
    expect(card!.image!.width).toBeGreaterThan(0);
  });

  it("takes the soonest first, and no more than it was asked for", async () => {
    await anEvent("Third", inDays(30));
    await anEvent("First", inDays(1));
    await anEvent("Second", inDays(10));
    await anEvent("Fourth", inDays(60));

    expect((await events.upcomingEventCards(3, now)).map((c) => c.title)).toEqual(["First", "Second", "Third"]);
    expect((await events.upcomingEventCards(1, now)).map((c) => c.title)).toEqual(["First"]);
  });

  it("🛑 shows nothing an ordinary visitor could not already see", async () => {
    // The block is on a public page. An unpublished event appearing in it would
    // announce something the Society has not announced, and a past one would
    // advertise a date that has gone.
    await anEvent("Not announced yet", inDays(2), { published: false });
    await anEvent("Last spring", inDays(-120));
    await anEvent("Coming up", inDays(4));

    expect((await events.upcomingEventCards(6, now)).map((c) => c.title)).toEqual(["Coming up"]);
  });
});

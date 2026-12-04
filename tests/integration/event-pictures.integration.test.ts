import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// module load, and defaults to the container's /data/uploads. Same guard as the
// website-media suite.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-event-pictures-"));

const hasDb = await testDbAvailable();

/** Real images off disk. A hand-built PNG was refused by the decoder once, and
 *  the reality-check rule says take the artefact rather than the memory of one. */
const png = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));
const otherPng = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/favicon-32.png", import.meta.url)));

// An event's promotional image and its speakers' headshots: what the service
// accepts, what it refuses, and what the public page is handed.
describe.skipIf(!hasDb)("event pictures (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let media: typeof import("../../src/services/site-media.js");

  const adminId = "00000000-0000-0000-0000-0000000000e1";
  const admin = { id: adminId, role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    media = await import("../../src/services/site-media.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: adminId, email: "pics@example.com", firstName: "Pat", lastName: "Ictures" });
  });

  const anEvent = async () => (await events.createEvent(admin, { title: "Annual Conference" })).id;

  it("saves a promotional image and speakers, and hands the public page resolved pictures", async () => {
    const id = await anEvent();
    const promo = await media.uploadPicture(admin, "events", { bytes: png(), mime: "image/png", filename: "promo.png", alt: "A hall of chairs" });
    const headshot = await media.uploadPicture(admin, "events", { bytes: otherPng(), mime: "image/png", filename: "ada.png", alt: "Ada Nkemelu" });

    const saved = await events.updateEvent(admin, id, {
      imageId: promo.id,
      speakers: [
        { name: "Dr Ada Nkemelu", bio: "Psychotherapist and supervisor.", imageId: headshot.id, email: "ada@example.org" },
        // A speaker with no picture is ordinary — plenty have none.
        { name: "Tomás Iriarte", bio: "Writes on Daseinsanalysis.", imageId: null, email: "tomas@example.org" },
      ],
      published: true,
    });

    // The ADMIN shape carries raw ids: the editor has the library already.
    expect(saved!.imageId).toBe(promo.id);
    expect(saved!.speakers.map((s) => s.imageId)).toEqual([headshot.id, null]);

    // The PUBLIC shape carries pictures the page can render without asking
    // anything else — url, description and intrinsic size.
    const publicEvent = await events.getEventBySlug(saved!.slug);
    expect(publicEvent!.image).toMatchObject({ url: `/api/website/image/${promo.id}`, alt: "A hall of chairs" });
    expect(publicEvent!.image!.width).toBeGreaterThan(0);
    expect(publicEvent!.speakers).toHaveLength(2);
    expect(publicEvent!.speakers[0]).toMatchObject({ name: "Dr Ada Nkemelu", image: { alt: "Ada Nkemelu" } });
    expect(publicEvent!.speakers[1]!.image).toBeNull();
  });

  it("🛑 drops a picture id the library does not hold, rather than storing a dangling one", async () => {
    const id = await anEvent();
    const real = await media.uploadPicture(admin, "events", { bytes: png(), mime: "image/png", filename: "real.png" });
    const notAPicture = "11111111-2222-3333-4444-555555555555";

    const saved = await events.updateEvent(admin, id, {
      imageId: notAPicture,
      speakers: [
        { name: "Ghost", bio: "", imageId: notAPicture, email: "ghost@example.org" },
        { name: "Real", bio: "", imageId: real.id, email: "real@example.org" },
      ],
    });

    // A headshot id lives inside JSONB and so carries no foreign key — this
    // check is the only thing between it and a permanently broken picture on a
    // public page.
    expect(saved!.imageId).toBeNull();
    expect(saved!.speakers.map((s) => s.imageId)).toEqual([null, real.id]);
    // And the save itself went through: losing a whole event's edits over a
    // picture somebody deleted in another tab would be the worse failure.
    expect(saved!.speakers.map((s) => s.name)).toEqual(["Ghost", "Real"]);
  });

  it("refuses a DOCUMENT where a picture belongs", async () => {
    const id = await anEvent();
    const pdf = await media.uploadFile(admin, {
      bytes: new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
      mime: "application/pdf",
      filename: "programme.pdf",
    });
    const saved = await events.updateEvent(admin, id, { imageId: pdf.id, speakers: [{ name: "X", bio: "", imageId: pdf.id, email: "x@example.org" }] });
    expect(saved!.imageId).toBeNull();
    expect(saved!.speakers[0]!.imageId).toBeNull();
  });
});

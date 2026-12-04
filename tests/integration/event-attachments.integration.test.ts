import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set BEFORE services are imported: storage.ts reads STORAGE_DIR once, at module load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-event-attachments-"));

const hasDb = await testDbAvailable();

/**
 * An event's attachment list is written by whoever may edit the event (a
 * Conference organiser included), and the public route serves what it names.
 * So the list may hold only files this event's own upload made, the served type
 * is the server's, and dropping an entry deletes nothing outside the event.
 */
describe.skipIf(!hasDb)("event attachments (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let storage: typeof import("../../src/services/storage.js");
  let events: typeof import("../../src/services/events.js");
  let route: typeof import("../../src/pages/api/events/[id]/attachment/[file].js");
  const admin = { id: "00000000-0000-0000-0000-0000000000ab", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    storage = await import("../../src/services/storage.js");
    events = await import("../../src/services/events.js");
    route = await import("../../src/pages/api/events/[id]/attachment/[file].js");
  });
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "events-office@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterAll(async () => resetDb());

  const anEvent = async (attachments: { key: string; name: string; mime: string; size: number }[] = []) => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Annual conference", slug: `annual-conference-${randomUUID().slice(0, 8)}`, startsAt: new Date("2027-03-14T10:00:00Z"), published: true, attachments })
      .returning();
    return ev!;
  };
  const enc = (s: string) => new TextEncoder().encode(s);
  const get = (id: string, file: string) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    route.GET({ params: { id, file }, request: new Request(`http://localhost/api/events/${id}/attachment/${file}`) } as any);

  it("an upload whose bytes are not what it declares is refused", async () => {
    const ev = await anEvent();
    const html = await events.uploadEventAttachment(admin, ev.id, enc("<!doctype html><script>alert(1)</script>"), "application/pdf", "programme.pdf");
    expect(html).toEqual({ ok: false, reason: "bad_type" });
    const pdf = await events.uploadEventAttachment(admin, ev.id, enc("%PDF-1.7\nThe programme"), "application/pdf", "programme.pdf");
    expect(pdf.ok).toBe(true);
  });

  it("a save cannot change the type a file is served as", async () => {
    const ev = await anEvent();
    const up = await events.uploadEventAttachment(admin, ev.id, enc("%PDF-1.7\nThe programme"), "application/pdf", "programme.pdf");
    if (!up.ok) throw new Error(up.reason);
    await events.updateEvent(admin, ev.id, { attachments: [{ ...up.attachment, mime: "text/html" }] });
    const [row] = await db.select({ attachments: schema.events.attachments }).from(schema.events).where(eq(schema.events.id, ev.id));
    expect(row!.attachments.map((a) => a.mime)).toEqual(["application/pdf"]);

    const res = await get(ev.id, up.attachment.key.split("/").pop()!);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toMatch(/(^|;\s*)sandbox(;|$)/);
  });

  it("a row already holding a wrong type is served by its key's type, and a picture shows inline", async () => {
    const ev = await anEvent();
    const pdfKey = `event-attachments/${ev.id}/${randomUUID()}.pdf`;
    const pngKey = `event-attachments/${ev.id}/${randomUUID()}.png`;
    await storage.putObject(pdfKey, enc("<script>alert(1)</script>"), "application/pdf");
    await storage.putObject(pngKey, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png");
    await db
      .update(schema.events)
      .set({ attachments: [{ key: pdfKey, name: "Programme.pdf", mime: "text/html", size: 25 }, { key: pngKey, name: "Map.png", mime: "image/png", size: 8 }] })
      .where(eq(schema.events.id, ev.id));

    const pdf = await get(ev.id, pdfKey.split("/").pop()!);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toMatch(/^attachment;/);
    const png = await get(ev.id, pngKey.split("/").pop()!);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-disposition")).toMatch(/^inline;/);
  });

  it("a key outside the event's own files is never kept, and dropping one deletes nothing", async () => {
    const galleyKey = `journal/${randomUUID()}/pdf.pdf`;
    await storage.putObject(galleyKey, enc("%PDF-1.7\nA galley"), "application/pdf");
    const other = await anEvent();
    const otherKey = `event-attachments/${other.id}/${randomUUID()}.pdf`;
    await storage.putObject(otherKey, enc("%PDF-1.7\nAnother event's file"), "application/pdf");

    // Named in a save: refused, so it never reaches the list.
    const ev = await anEvent();
    await events.updateEvent(admin, ev.id, {
      attachments: [
        { key: `event-attachments/../${galleyKey}`, name: "x", mime: "application/pdf", size: 1 },
        { key: otherKey, name: "y", mime: "application/pdf", size: 1 },
      ],
    });
    const [saved] = await db.select({ attachments: schema.events.attachments }).from(schema.events).where(eq(schema.events.id, ev.id));
    expect(saved!.attachments).toEqual([]);

    // Already on a row (written before the rule): leaving the list deletes nothing.
    await db
      .update(schema.events)
      .set({ attachments: [{ key: `event-attachments/../${galleyKey}`, name: "x", mime: "application/pdf", size: 1 }, { key: otherKey, name: "y", mime: "application/pdf", size: 1 }] })
      .where(eq(schema.events.id, ev.id));
    await events.updateEvent(admin, ev.id, { attachments: [] });
    expect(await storage.getObject(galleyKey)).not.toBeNull();
    expect(await storage.getObject(otherKey)).not.toBeNull();

    // The event's own file does go when it leaves the list.
    const up = await events.uploadEventAttachment(admin, ev.id, enc("%PDF-1.7\nOurs"), "application/pdf", "ours.pdf");
    if (!up.ok) throw new Error(up.reason);
    await events.updateEvent(admin, ev.id, { attachments: [up.attachment] });
    await events.updateEvent(admin, ev.id, { attachments: [] });
    expect(await storage.getObject(up.attachment.key)).toBeNull();
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR at load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-speaker-photo-"));

// A delete that can be made to fail, over the real storage for everything else.
const storage = vi.hoisted(() => ({ failDeletes: false }));
vi.mock("../../src/services/storage.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/storage.js")>();
  return { ...real, deleteObject: async (...a: Parameters<typeof real.deleteObject>) => (storage.failDeletes ? false : real.deleteObject(...a)) };
});

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Who may change, and who may see, a person's speaker photo.
describe.skipIf(!hasDb)("speaker photo (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let photo: typeof import("../../src/services/speaker-photo.js");

  const admin = { id: "00000000-0000-0000-0000-00000000d0a1", role: "events_admin" as const };
  const org = { id: "00000000-0000-0000-0000-00000000d0a2", role: "conference_organiser" as const };
  const superadmin = { id: "00000000-0000-0000-0000-00000000d0a3", role: "superadmin" as const };
  const web = { id: "00000000-0000-0000-0000-00000000d0a4", role: "website_editor" as const };
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const JPG_MIME = "image/png";

  let onConference: string;
  let onWorkshop: string;
  let nowhere: string;
  let confId: string;
  let workshopId: string;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    photo = await import("../../src/services/speaker-photo.js");
  });
  afterAll(async () => resetDb());

  const person = async (email: string, first: string) => (await db.insert(schema.members).values({ email, firstName: first, lastName: "Speaker" }).returning({ id: schema.members.id }))[0]!.id;
  const up = (actor: never, id: string) => photo.uploadSpeakerPhoto(actor, id, new Uint8Array(PNG), JPG_MIME);
  const path = async (id: string) => (await db.select({ p: schema.members.speakerPhotoPath }).from(schema.members).where(eq(schema.members.id, id)))[0]!.p;

  beforeEach(async () => {
    await resetDb();
    storage.failDeletes = false;
    await db.insert(schema.members).values([
      { id: admin.id, email: "ev@example.org", firstName: "Eve", lastName: "Events" },
      { id: org.id, email: "co@example.org", firstName: "Connie", lastName: "Farrow" },
      { id: superadmin.id, email: "su@example.org", firstName: "Sue", lastName: "Per" },
      { id: web.id, email: "web@example.org", firstName: "Wes", lastName: "Ed" },
    ]);
    onConference = await person("a@example.org", "Ada");
    onWorkshop = await person("b@example.org", "Bea");
    nowhere = await person("c@example.org", "Cy");
    confId = (await events.createEvent(admin, { title: "Conference", category: "conference" } as never)).id;
    workshopId = (await events.createEvent(admin, { title: "Workshop", category: "workshop" } as never)).id;
    await events.updateEvent(admin, confId, { people: [{ memberId: onConference, role: "speaker" }] });
    await events.updateEvent(admin, workshopId, { people: [{ memberId: onWorkshop, role: "speaker" }] });
  });

  it("starts a past guest speaker from their old billing, replacing nothing of theirs", async () => {
    const storageSvc = await import("../../src/services/storage.js");
    const people = await import("../../src/services/event-people.js");
    await storageSvc.putObject("site/ada.png", new Uint8Array(PNG), JPG_MIME);
    const [file] = await db.insert(schema.siteFiles).values({ title: "Ada", storageKey: "site/ada.png", filename: "ada.png", contentType: JPG_MIME, sizeBytes: PNG.length }).returning({ id: schema.siteFiles.id });
    const past = (await events.createEvent(admin, { title: "Last year", category: "conference" } as never)).id;
    await db.update(schema.events).set({ startsAt: new Date("2025-01-10T10:00:00Z"), endsAt: null, published: true }).where(eq(schema.events.id, past));
    await db.insert(schema.eventPeople).values([
      { eventId: past, memberId: nowhere, name: "Dr Cy Speaker", bio: "Cy, last year.", imageId: file!.id },
      { eventId: past, memberId: onWorkshop, name: "Bea Speaker", bio: "Bea, last year.", imageId: file!.id },
    ]);
    await db.update(schema.members).set({ speakerBio: "Bea's own." }).where(eq(schema.members.id, onWorkshop));

    expect(await people.personCardFor(nowhere)).toMatchObject({ bio: "Cy, last year.", guestPhotoUrl: `/api/website/image/${file!.id}` });
    expect((await people.personCardFor(onWorkshop))!.bio).toBe("Bea's own.");

    await events.updateEvent(admin, confId, { people: [{ memberId: nowhere, role: "speaker" }, { memberId: onWorkshop, role: "speaker" }] });
    await people.fillFromPastGuest(admin, [nowhere, onWorkshop]);
    const bios = await Promise.all([nowhere, onWorkshop].map(async (id) => (await db.select({ bio: schema.members.speakerBio }).from(schema.members).where(eq(schema.members.id, id)))[0]!.bio));
    expect(bios).toEqual(["Cy, last year.", "Bea's own."]);
    expect(await path(nowhere)).toMatch(/speaker\./);
    expect((await people.personCardFor(nowhere))!.guestPhotoUrl).toBeUndefined();
  });

  it("lets an Events admin set and remove the photo of somebody billed on an event", async () => {
    expect(await up(admin as never, onWorkshop)).toMatchObject({ ok: true });
    expect(await path(onWorkshop)).toMatch(/speaker\./);
    expect(await photo.removeSpeakerPhoto(admin as never, onWorkshop)).toBe("removed");
    expect(await path(onWorkshop)).toBeNull();
  });

  it("lets a Conference organiser do it for somebody billed at a conference", async () => {
    expect(await up(org as never, onConference)).toMatchObject({ ok: true });
  });

  it("🛑 refuses a Conference organiser a photo of somebody billed only at an event they may not edit", async () => {
    await expect(up(org as never, onWorkshop)).rejects.toThrow(/not billed on an event you can edit/i);
    expect(await path(onWorkshop)).toBeNull();
    expect(await up(admin as never, onWorkshop)).toMatchObject({ ok: true });
    await expect(photo.removeSpeakerPhoto(org as never, onWorkshop)).rejects.toThrow(/not billed on an event you can edit/i);
    expect(await path(onWorkshop), "the organiser deleted a photo they had no event for").not.toBeNull();
  });

  it("🛑 refuses anybody a photo for a person billed nowhere, even an Events admin", async () => {
    await expect(up(admin as never, nowhere)).rejects.toThrow(/not billed/i);
    await expect(up(superadmin as never, nowhere)).rejects.toThrow(/not billed/i);
  });

  it("counts a host as billed", async () => {
    const host = await person("h@example.org", "Hal");
    await events.updateEvent(admin, workshopId, { organisers: [host] });
    expect(await up(admin as never, host)).toMatchObject({ ok: true });
  });

  it("refuses a role with no Events access", async () => {
    await expect(up(web as never, onConference)).rejects.toThrow();
  });

  it("🛑 keeps the old file and column, and reports the stranded key if rollback fails", async () => {
    const store = await import("../../src/services/storage.js");
    const oldKey = `members/${onConference}/speaker.jpg`;
    const newKey = `members/${onConference}/speaker.png`;
    const avatar = `members/${onConference}/avatar.png`;
    expect(await store.putObject(oldKey, new Uint8Array(PNG), "image/jpeg")).toBe(true);
    expect(await store.putObject(avatar, new Uint8Array(PNG), "image/png")).toBe(true);
    await db.update(schema.members).set({ speakerPhotoPath: oldKey, avatarPath: avatar }).where(eq(schema.members.id, onConference));
    storage.failDeletes = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await up(admin as never, onConference)).toEqual({ ok: false, reason: "storage" });
      expect(await path(onConference)).toBe(oldKey);
      expect(await store.getObject(newKey)).not.toBeNull();
      expect(error).toHaveBeenCalledWith(`[photo-bin] Rollback failed; stranded storage key: ${newKey}`);
      error.mockClear();
      expect(await photo.copyProfileToSpeakerPhoto(admin as never, onConference, true, confId)).toEqual({ ok: false, reason: "storage" });
      expect(error).toHaveBeenCalledWith(`[photo-bin] Rollback failed; stranded storage key: ${newKey}`);
      expect(await path(onConference)).toBe(oldKey);
      expect(await photo.removeSpeakerPhoto(admin as never, onConference)).toBe("storage");
      const { DELETE } = await import("../../src/pages/api/members/[id]/speaker-photo.js");
      const response = await DELETE({ params: { id: onConference }, locals: { actor: admin } } as never) as Response;
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "The photo could not be removed" });
      expect(await path(onConference)).toBe(oldKey);
      expect(await store.getObject(oldKey)).not.toBeNull();
    } finally {
      error.mockRestore();
      storage.failDeletes = false;
      for (const key of [oldKey, newKey, avatar]) await store.deleteObject(key, { everywhere: true });
    }
  });

  it("🛑 writes an Activity line each time a profile photo is used, and keeps it when an upload clears the columns", async () => {
    await db.update(schema.members).set({ avatarPath: `members/${onConference}/avatar.png` }).where(eq(schema.members.id, onConference));
    const { putObject } = await import("../../src/services/storage.js");
    await putObject(`members/${onConference}/avatar.png`, new Uint8Array(PNG), "image/png");
    expect(await photo.copyProfileToSpeakerPhoto(org as never, onConference, true, confId)).toMatchObject({ ok: true });
    expect(await photo.copyProfileToSpeakerPhoto(org as never, onConference, false, confId)).toEqual({ ok: false, reason: "no_permission" });
    // An upload clears the two columns: the record must outlive that.
    expect(await up(admin as never, onConference)).toMatchObject({ ok: true });
    const lines = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.speaker_photo_from_profile"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ actorId: org.id, subjectId: onConference, subjectLabel: "Conference", detail: { eventId: confId } });
  });

  it("🛑 clears the permission record when the confirming member is erased (a foreign key, set null)", async () => {
    await db.update(schema.members).set({ speakerPhotoPermissionBy: org.id, speakerPhotoPermissionAt: new Date() }).where(eq(schema.members.id, onConference));
    await db.delete(schema.members).where(eq(schema.members.id, org.id));
    const [row] = await db.select({ by: schema.members.speakerPhotoPermissionBy }).from(schema.members).where(eq(schema.members.id, onConference));
    expect(row!.by).toBeNull();
  });

  describe("GET /api/members/[id]/speaker-card: who may read it", () => {
    const call = async (actor: unknown) => {
      const { GET } = await import("../../src/pages/api/members/[id]/speaker-card.js");
      return GET({ params: { id: onConference }, locals: { actor } } as never) as Promise<Response>;
    };
    it("refuses a Conference organiser", async () => {
      expect((await call(org)).status).toBe(403);
    });
    it("lets an Events admin read it", async () => {
      const r = await call(admin);
      expect(r.status).toBe(200);
      expect(((await r.json()) as { card: { memberId: string } }).card.memberId).toBe(onConference);
    });
  });

  describe("who may see it", () => {
    beforeEach(async () => {
      await up(admin as never, onConference);
    });

    it("is private while the person is on no published event: staff who read people only", async () => {
      expect(await photo.getSpeakerPhoto(null as never, onConference)).toBeNull();
      expect(await photo.getSpeakerPhoto({ id: crypto.randomUUID(), role: "member" } as never, onConference)).toBeNull();
      expect(await photo.getSpeakerPhoto(web as never, onConference)).toBeNull();
      expect(await photo.getSpeakerPhoto(superadmin as never, onConference)).toMatchObject({ public: false });
    });

    it("is public once an event they are billed on is published", async () => {
      await events.updateEvent(admin, confId, { published: true });
      expect(await photo.getSpeakerPhoto(null as never, onConference)).toMatchObject({ public: true, mime: "image/png" });
    });
  });

  // The three choices (28 Nov 2026): initials, their profile photo on a
  // recorded permission, or an upload.
  describe("the profile photo as their speaker photo", () => {
    let storageApi: typeof import("../../src/services/storage.js");
    let people: typeof import("../../src/services/event-people.js");
    beforeAll(async () => {
      storageApi = await import("../../src/services/storage.js");
      people = await import("../../src/services/event-people.js");
    });
    const giveProfilePhoto = async (id: string) => {
      const key = `members/${id}/avatar.png`;
      expect(await storageApi.putObject(key, new Uint8Array(PNG), "image/png")).toBe(true);
      await db.update(schema.members).set({ avatarPath: key }).where(eq(schema.members.id, id));
    };
    const permission = async (id: string) =>
      (await db.select({ by: schema.members.speakerPhotoPermissionBy, at: schema.members.speakerPhotoPermissionAt }).from(schema.members).where(eq(schema.members.id, id)))[0]!;

    it("🛑 does nothing without the organiser's confirmation of permission", async () => {
      await giveProfilePhoto(onWorkshop);
      expect(await photo.copyProfileToSpeakerPhoto(admin as never, onWorkshop, false)).toEqual({ ok: false, reason: "no_permission" });
      expect(await path(onWorkshop)).toBeNull();
      expect((await permission(onWorkshop)).at).toBeNull();
    });

    it("is refused for somebody with no profile photo", async () => {
      expect(await photo.copyProfileToSpeakerPhoto(admin as never, onWorkshop, true)).toEqual({ ok: false, reason: "no_profile_photo" });
    });

    it("copies it, records who confirmed and when, and the editor's card says so", async () => {
      await giveProfilePhoto(onWorkshop);
      const before = Date.now();
      expect(await photo.copyProfileToSpeakerPhoto(admin as never, onWorkshop, true)).toMatchObject({ ok: true });
      expect(await path(onWorkshop)).toBe(`members/${onWorkshop}/speaker.png`);
      expect(await storageApi.getObject(`members/${onWorkshop}/speaker.png`)).not.toBeNull();
      const p = await permission(onWorkshop);
      expect(p.by).toBe(admin.id);
      expect(p.at!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      const [card] = await people.eventPersonCardsForEditor(workshopId);
      expect(card).toMatchObject({ photoSource: "profile", permissionBy: "Eve Events", profilePhotoUrl: `/api/members/${onWorkshop}/photo` });
    });

    it("🛑 keeps a Conference organiser to the people of events they may edit", async () => {
      await giveProfilePhoto(onWorkshop);
      await expect(photo.copyProfileToSpeakerPhoto(org as never, onWorkshop, true)).rejects.toThrow(/not billed on an event you can edit/i);
    });

    it("an upload, or going back to initials, clears the permission record", async () => {
      await giveProfilePhoto(onWorkshop);
      await photo.copyProfileToSpeakerPhoto(admin as never, onWorkshop, true);
      expect(await up(admin as never, onWorkshop)).toMatchObject({ ok: true });
      expect((await permission(onWorkshop)).at).toBeNull();
      expect((await people.eventPersonCardsForEditor(workshopId))[0]).toMatchObject({ photoSource: "upload", permissionBy: null });
      await photo.copyProfileToSpeakerPhoto(admin as never, onWorkshop, true);
      expect(await photo.removeSpeakerPhoto(admin as never, onWorkshop)).toBe("removed");
      expect(await permission(onWorkshop)).toEqual({ by: null, at: null });
      expect((await people.eventPersonCardsForEditor(workshopId))[0]).toMatchObject({ photoSource: "initials", photoUrl: null });
    });
  });

  // A person picked in the editor, before the event holds them.
  it("gives the card of somebody not yet on the event, their own paragraph and photos included", async () => {
    const people = await import("../../src/services/event-people.js");
    await db.update(schema.members).set({ speakerBio: "Writes on Heidegger.", avatarPath: `members/${nowhere}/avatar.png` }).where(eq(schema.members.id, nowhere));
    expect(await people.personCardFor(nowhere)).toMatchObject({ memberId: nowhere, recordName: "Cy Speaker", bio: "Writes on Heidegger.", shownName: "", photoSource: "initials", profilePhotoUrl: `/api/members/${nowhere}/photo` });
    expect(await people.personCardFor(crypto.randomUUID())).toBeNull();
  });
});

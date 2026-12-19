import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-erase-headshots-"));

const hasDb = await testDbAvailable();

// A guest speaker's headshot lives in the website file library, pointed at by
// their event entry. Erasing them takes the file only when nothing else uses
// it; otherwise it stays, named, for the office. And a person erased or
// archived leaves the public committee page.
describe.skipIf(!hasDb)("erasing a guest speaker's headshot, and the committee page (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let erase: typeof import("../../src/services/member-erase.js");
  let archive: typeof import("../../src/services/member-archive.js");
  let committee: typeof import("../../src/services/committee.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };

  beforeAll(async () => {
    db = await getTestDb();
    erase = await import("../../src/services/member-erase.js");
    archive = await import("../../src/services/member-archive.js");
    committee = await import("../../src/services/committee.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "o@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
  });

  const person = async (email: string, first = "Ada", last = "Nkemelu") => {
    const [m] = await db.insert(schema.members).values({ email, firstName: first, lastName: last }).returning({ id: schema.members.id });
    return m!.id;
  };
  const headshot = async (title: string) => {
    const [f] = await db
      .insert(schema.siteFiles)
      .values({ title, storageKey: `website/${title.replace(/\s/g, "-")}.jpg`, filename: `${title}.jpg`, contentType: "image/jpeg", sizeBytes: 10 })
      .returning({ id: schema.siteFiles.id });
    return f!.id;
  };
  const eventOf = async (slug: string, extra: Record<string, unknown> = {}) => {
    const [e] = await db.insert(schema.events).values({ slug, title: slug, startsAt: new Date("2027-05-01T10:00:00Z"), ...extra }).returning({ id: schema.events.id });
    return e!.id;
  };
  const speaker = async (eventId: string, memberId: string, imageId: string) => db.insert(schema.eventPeople).values({ eventId, memberId, imageId, name: "Dr Ada Nkemelu" });
  const fileRows = async (id: string) => db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, id));

  it("deletes a headshot nothing else uses, and counts it in the dialog", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("Ada Nkemelu");
    await speaker(await eventOf("talk"), ada, img);

    const inv = await erase.eraseInventory(actor, ada);
    expect(inv!.deleted.map((d) => d.label)).toContain("Speaker headshot in Website files: “Ada Nkemelu”");
    expect(inv!.kept.filter((k) => k.label.startsWith("Website file"))).toEqual([]);

    expect(await erase.eraseMember(actor, ada, "Ada Nkemelu")).toEqual({ ok: true });
    expect(await fileRows(img)).toEqual([]);
  });

  it("records the deleted and kept file ids in the audit entry", async () => {
    const ada = await person("ada@example.org");
    const bo = await person("bo@example.org", "Bo", "Other");
    const gone = await headshot("Gone");
    const stays = await headshot("Stays");
    await speaker(await eventOf("talk"), ada, gone);
    await speaker(await eventOf("t2"), ada, stays);
    await speaker(await eventOf("t3"), bo, stays);
    await erase.eraseMember(actor, ada, "Ada Nkemelu");
    const [row] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted"));
    expect((row!.detail as { headshots: unknown }).headshots).toEqual({ deleted: [gone], kept: [stays] });
  });

  it("refuses the whole erase when storage will not delete a headshot, leaving the file and the person", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("Ada Nkemelu");
    await speaker(await eventOf("talk"), ada, img);
    const storage = await import("../../src/services/storage.js");
    const spy = vi.spyOn(storage, "deleteObject").mockResolvedValue(false);
    try {
      expect(await erase.eraseMember(actor, ada, "Ada Nkemelu")).toEqual({ ok: false, reason: "storage" });
    } finally {
      spy.mockRestore();
    }
    expect(await fileRows(img)).toHaveLength(1);
    expect(await db.select().from(schema.members).where(eq(schema.members.id, ada))).toHaveLength(1);
  });

  it("keeps a headshot an earlier published version of a page showed", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("Old page photo");
    await speaker(await eventOf("talk"), ada, img);
    const words = (body: string) => ({ title: "T", heading: "T", description: "", body });
    const [page] = await db.insert(schema.sitePages).values({ slug: "about", draft: words("<p>now</p>"), published: words("<p>now</p>"), publishedAt: new Date() }).returning();
    await db.insert(schema.sitePageVersions).values({ pageId: page!.id, content: words(`<img src="/api/website/image/${img}">`) });
    expect(await erase.eraseMember(actor, ada, "Ada Nkemelu")).toEqual({ ok: true, keptFiles: ["Old page photo"] });
  });

  it("does not let the erased person's own bio keep their headshot", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("Ada Nkemelu");
    await db.insert(schema.eventPeople).values({ eventId: await eventOf("talk"), memberId: ada, imageId: img, name: "Dr Ada", bio: `<img src="/api/website/image/${img}">` });
    expect(await erase.eraseMember(actor, ada, "Ada Nkemelu")).toEqual({ ok: true });
    expect(await fileRows(img)).toEqual([]);
  });

  it("names an email only to a role that can read emails, and decides the same for both", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("In an email");
    await speaker(await eventOf("talk"), ada, img);
    await db.insert(schema.emailCampaigns).values({ subject: "Secret subject", blocks: [{ type: "image", url: `/api/website/image/${img}` }] } as never);
    const [sec] = await db.insert(schema.members).values({ email: "s@example.org", firstName: "S", lastName: "Ecretary" }).returning({ id: schema.members.id });
    await db.insert(schema.memberRoles).values({ memberId: sec!.id, role: "registration_admin" });
    const reason = async (a: { id: string; role: string }) => (await erase.eraseInventory(a as never, ada))!.kept.find((k) => k.label.startsWith("Website file"))!.reason;
    expect(await reason({ id: sec!.id, role: "registration_admin" })).not.toContain("Secret subject");
    expect(await reason(actor)).toContain("Secret subject");
  });

  it("also takes the earlier versions the bin holds for it", async () => {
    const ada = await person("ada@example.org");
    const img = await headshot("Ada Nkemelu");
    await speaker(await eventOf("talk"), ada, img);
    await db.insert(schema.siteFilesBin).values({ id: crypto.randomUUID(), row: {}, title: "Ada Nkemelu", storageKey: "website/bin/x/ada.jpg", fileId: img });

    expect(await erase.eraseMember(actor, ada, "Ada Nkemelu")).toEqual({ ok: true });
    expect(await db.select().from(schema.siteFilesBin)).toEqual([]);
  });

  it("keeps one another person's entry still uses, and says so", async () => {
    const ada = await person("ada@example.org");
    const bo = await person("bo@example.org", "Bo", "Other");
    const img = await headshot("Shared photo");
    await speaker(await eventOf("talk"), ada, img);
    await speaker(await eventOf("other"), bo, img);

    const inv = await erase.eraseInventory(actor, ada);
    expect(inv!.kept.find((k) => k.label === "Website file “Shared photo”")?.reason).toContain("/events/other");

    const r = await erase.eraseMember(actor, ada, "Ada Nkemelu");
    expect(r).toEqual({ ok: true, keptFiles: ["Shared photo"] });
    expect(await fileRows(img)).toHaveLength(1);
  });

  it("keeps one a page, an event's picture, a cover or an email shows", async () => {
    const ada = await person("ada@example.org");
    const onPage = await headshot("On a page");
    const eventPic = await headshot("Event picture");
    const cover = await headshot("A cover");
    const inEmail = await headshot("In an email");
    const inBio = await headshot("In a bio");
    const ev = await eventOf("talk");
    // One entry per person per event, so each headshot gets an event of its own.
    const others = await Promise.all([eventOf("a"), eventOf("b"), eventOf("c"), eventOf("d")]);
    await speaker(others[0]!, ada, eventPic);
    await speaker(others[1]!, ada, cover);
    await speaker(others[2]!, ada, inEmail);
    await speaker(others[3]!, ada, inBio);
    await speaker(await eventOf("e"), ada, onPage);

    const words = (body: string) => ({ title: "T", heading: "T", description: "", body });
    await db.insert(schema.sitePages).values({ slug: "about", draft: words(`<img src="/api/website/image/${onPage}">`), published: words(""), publishedAt: new Date() });
    await db.update(schema.events).set({ imageId: eventPic }).where(eq(schema.events.id, ev));
    await db.insert(schema.siteFiles).values({ title: "Issue", storageKey: "website/issue.pdf", filename: "issue.pdf", contentType: "application/pdf", sizeBytes: 10, coverFileId: cover });
    await db.insert(schema.emailCampaigns).values({ subject: "News", blocks: [{ type: "image", url: `/api/website/image/${inEmail}` }] } as never);
    await db.update(schema.events).set({ description: `<img src="/api/website/image/${inBio}">` }).where(eq(schema.events.id, ev));

    const r = await erase.eraseMember(actor, ada, "Ada Nkemelu");
    expect(r).toMatchObject({ ok: true });
    for (const img of [onPage, eventPic, cover, inEmail, inBio]) expect(await fileRows(img)).toHaveLength(1);
    expect((r as { keptFiles: string[] }).keptFiles.sort()).toEqual(["A cover", "Event picture", "In a bio", "In an email", "On a page"]);
  });

  describe("the public committee page", () => {
    const appoint = async (memberId: string, displayName: string | null = null) => {
      const [pos] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec", position: 0 }).returning();
      await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId, displayName, position: 0 });
    };
    const names = async () => (await committee.getCommittee()).exec.flatMap((p) => p.holders.map((h) => h.name));

    it("leaves out an archived post-holder, keeps the appointment, and brings them back on reinstating", async () => {
      const m = await person("chair@example.org", "Mary", "Chair");
      await appoint(m, "Dr Mary Chair");
      expect(await names()).toEqual(["Dr Mary Chair"]);

      expect(await archive.archiveMember(actor, m, { reason: "Asked to leave" })).toEqual({ ok: true });
      expect(await names()).toEqual([]);
      expect(await db.select().from(schema.committeeAppointments)).toHaveLength(1);

      await archive.reinstateMember(actor, m);
      expect(await names()).toEqual(["Dr Mary Chair"]);
    });

    it("clears the display name when the person is erased, keeping the appointment", async () => {
      const m = await person("chair@example.org", "Mary", "Chair");
      await appoint(m, "Dr Mary Chair");
      expect(await erase.eraseMember(actor, m, "Mary Chair")).toEqual({ ok: true });

      expect(await names()).toEqual([]);
      const [row] = await db.select().from(schema.committeeAppointments);
      expect(row).toMatchObject({ memberId: null, displayName: null });
    });
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR at load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-large-pictures-"));

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A big picture is sent from an address a proxy can tell from the small ones
// (lib/large-pictures.ts), with the same type and the same rule for who may see it.
describe.skipIf(!hasDb)("big pictures (integration)", () => {
  const admin = { id: "00000000-0000-0000-0000-00000000c0a1", role: "superadmin" as const };
  const person = "00000000-0000-0000-0000-00000000c0a2";
  const picture = { small: "00000000-0000-4000-8000-0000000000c1", big: "00000000-0000-4000-8000-0000000000c2" };
  const issue = "00000000-0000-4000-8000-0000000000c3";
  const email = "00000000-0000-4000-8000-0000000000c4.png";
  const routes = {
    picture: () => import("../../src/pages/api/website/image/[id].js"),
    document: () => import("../../src/pages/api/website/document/[id].js"),
    cover: () => import("../../src/pages/api/journal/issues/[id]/cover.js"),
    email: () => import("../../src/pages/campaign-images/[file].js"),
    photo: () => import("../../src/pages/api/members/[id]/photo.js"),
    speaker: () => import("../../src/pages/api/members/[id]/speaker-photo.js"),
  };
  let put: (key: string, size: number) => Promise<unknown>;

  const get = async (route: keyof typeof routes, path: string, params: Record<string, string>, actor: unknown = null) => {
    const url = new URL(path, "http://localhost");
    const context = { params, url, request: new Request(url), clientAddress: "127.0.0.1", locals: { actor }, redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    return (await routes[route]()).GET(context as any);
  };
  const sent = async (res: Response) => [res.status, res.headers.get("location") ?? res.headers.get("content-type"), (await res.arrayBuffer()).byteLength];

  beforeAll(async () => {
    const db = await getTestDb();
    const schema = await import("../../src/db/schema/index.js");
    const storage = await import("../../src/services/storage.js");
    put = (key, size) => storage.putObject(key, new Uint8Array(size), "image/png");
    await resetDb();
    await db.insert(schema.members).values([
      { id: admin.id, email: "a@example.org", firstName: "A", lastName: "B" },
      { id: person, email: "c@example.org", firstName: "C", lastName: "D", avatarPath: "photo.png", speakerPhotoPath: "photo.png" },
    ]);
    for (const [name, id] of Object.entries(picture)) await db.insert(schema.siteFiles).values({ id, title: name, storageKey: `${name}.png`, filename: `${name}.png`, contentType: "image/png", sizeBytes: name === "big" ? 3_000_001 : 3_000_000 });
    await put("big.png", 3_000_001);
    await put("small.png", 3_000_000);
    await db.insert(schema.journalIssues).values({ id: issue, slug: "1-1", title: "One", publishedAt: new Date("2020-01-01"), coverImageKey: "cover.png" });
    expect(await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.id, issue))).toHaveLength(1);
  });
  afterAll(async () => resetDb());

  it("sends a website picture over 3 MB from the document's address, as the same picture", async () => {
    expect(await sent(await get("picture", `/api/website/image/${picture.small}`, { id: picture.small }))).toEqual([200, "image/png", 3_000_000]);
    expect(await sent(await get("picture", `/api/website/image/${picture.big}`, { id: picture.big }))).toEqual([302, `/api/website/document/${picture.big}`, 0]);
    const res = await get("document", `/api/website/document/${picture.big}`, { id: picture.big });
    expect(res.headers.get("content-disposition")).toMatch(/^inline/);
    expect(await sent(res)).toEqual([200, "image/png", 3_000_001]);
  });

  const others = [
    ["cover", `/api/journal/issues/${issue}/cover`, { id: issue }, "cover.png", 3_000_000],
    ["email", `/campaign-images/${email}`, { file: email }, `campaign-images/${email}`, 3_000_000],
    ["photo", `/api/members/${person}/photo`, { id: person }, "photo.png", 1_000_000],
    ["speaker", `/api/members/${person}/speaker-photo`, { id: person }, "photo.png", 1_000_000],
  ] as const;
  it.each(others)("sends a big one from its own address with ?large: %s", async (route, path, params, key, most) => {
    await put(key, most);
    expect(await sent(await get(route, `${path}?v=2`, params, admin))).toEqual([200, "image/png", most]);
    await put(key, most + 1);
    expect(await sent(await get(route, path, params, admin))).toEqual([302, `${path}?large`, 0]);
    expect(await sent(await get(route, `${path}?v=2`, params, admin))).toEqual([302, `${path}?large&v=2`, 0]);
    expect(await sent(await get(route, `${path}?large&v=2`, params, admin))).toEqual([200, "image/png", most + 1]);
  });

  it("asks who may see a photo at both addresses", async () => {
    await put("photo.png", 1_000_001);
    for (const search of ["", "?large"]) expect((await get("photo", `/api/members/${person}/photo${search}`, { id: person })).status).toBe(404);
  });
});

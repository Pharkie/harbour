import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

const film = vi.hoisted(() => ({
  title: "Tour of the website",
  file: "tour-r2.mp4",
  poster: "tour-r2-poster.jpg",
  seconds: 62,
  transcript: ["Welcome", "Browse the website"],
}));
vi.mock("../../src/lib/org.js", () => ({ ONBOARDING_FILM: film }));

// The film is read from the uploads store; here, ten known bytes, and a poster.
const uploads = mkdtempSync(join(tmpdir(), "harbour-film-"));
mkdirSync(join(uploads, "media"));
writeFileSync(join(uploads, "media/tour-r2.mp4"), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
writeFileSync(join(uploads, "media/tour-r2-poster.jpg"), new Uint8Array([255, 216]));
afterAll(() => rmSync(uploads, { recursive: true, force: true }));
vi.stubEnv("STORAGE_DIR", uploads);
for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) vi.stubEnv(name, "");
const { memberFilmResponse } = await import("../../src/services/member-film.js");
const { GET } = await import("../../src/pages/media/[file].ts");

const bytes = async (r: Response) => [...new Uint8Array(await r.arrayBuffer())];
// the route as Astro calls it, with or without a signed-in member
const get = (file: string, member: unknown, range?: string) =>
  (GET as unknown as (c: unknown) => Promise<Response> | Response)({
    params: { file },
    locals: { member },
    request: new Request(`http://x/media/${file}`, range ? { headers: { range } } : {}),
  });

describe("the member film's files (services/member-film.ts, pages/media/[file].ts)", () => {
  it("refuses a signed-out request, and a session that has expired (no member), with nothing a cache keeps", async () => {
    for (const member of [undefined, null]) {
      const r = await get(film.file, member);
      expect(r.status).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    expect((await get(film.file, { id: "m" })).status).toBe(200);
  });

  it("answers a byte range, which Safari needs before it plays a video", async () => {
    const r = await memberFilmResponse(film.file, "bytes=2-4");
    expect(r.status).toBe(206);
    expect([r.headers.get("content-range"), r.headers.get("content-length")]).toEqual(["bytes 2-4/10", "3"]);
    expect(await bytes(r)).toEqual([2, 3, 4]);
  });

  it("answers an open range and a suffix range", async () => {
    expect(await bytes(await memberFilmResponse(film.file, "bytes=7-"))).toEqual([7, 8, 9]);
    expect(await bytes(await memberFilmResponse(film.file, "bytes=-2"))).toEqual([8, 9]);
  });

  it("sends the whole file without a range, and for a reversed one", async () => {
    for (const range of [null, "bytes=5-2"]) {
      const r = await memberFilmResponse(film.file, range);
      expect(r.status).toBe(200);
      expect(r.headers.get("accept-ranges")).toBe("bytes");
      expect((await bytes(r)).length).toBe(10);
    }
  });

  it("refuses a range it cannot meet with 416, its size, and no-store", async () => {
    for (const range of ["bytes=20-30", "bytes=-0"]) {
      const r = await memberFilmResponse(film.file, range);
      expect(r.status).toBe(416);
      expect(r.headers.get("content-range")).toBe("bytes */10");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("serves the poster as a JPEG", async () => {
    const r = await memberFilmResponse(film.poster, null);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
  });

  it("serves nothing off its list, inherited names included, and a missing file is not cached", async () => {
    for (const name of ["../.env", "constructor", "toString", "__proto__", "tour.mp4"]) {
      const r = await memberFilmResponse(name, null);
      expect(r.status, name).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("serves no film without an installed film configuration", async () => {
    vi.resetModules();
    vi.doMock("../../src/lib/org.js", () => ({ ONBOARDING_FILM: null }));
    const { memberFilmResponse: noFilm } = await import("../../src/services/member-film.js");
    try {
      for (const name of [film.file, film.poster]) {
        const response = await noFilm(name, null);
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    } finally {
      vi.doUnmock("../../src/lib/org.js");
    }
  });
});

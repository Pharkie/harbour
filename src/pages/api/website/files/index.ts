import type { APIRoute } from "astro";

import { FILE_KINDS, FILE_SORTS, type FileKind, type FileSort } from "../../../../lib/site-files.js";
import { jsonRoute } from "../../../../services/authz.js";
import { assertLibraryUpload, listFilesWithLists, uploadFile, type FileFilter } from "../../../../services/site-media.js";

// The one file library: list it, and put something in it. Multipart on POST
// (field "file"), because that is what a browser sends.
export const prerender = false;

/** Field by field, never a spread: a query string is user input. */
function filterFrom(url: URL): FileFilter {
  const filter: FileFilter = {};
  const folder = url.searchParams.get("folder");
  if (folder) filter.folderId = folder === "unfiled" ? "unfiled" : folder;
  const query = url.searchParams.get("q");
  if (query) filter.query = query;
  const kinds = url.searchParams.getAll("kind").filter((k): k is FileKind => FILE_KINDS.includes(k as FileKind));
  if (kinds.length) filter.kinds = kinds;
  const sort = url.searchParams.get("sort");
  if (sort && FILE_SORTS.includes(sort as FileSort)) filter.sort = sort as FileSort;
  return filter;
}

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => Response.json(await listFilesWithLists(locals.actor, filterFrom(url))));

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  // Before the body: `uploadFile` asserts the same thing once the whole upload
  // is already in memory.
  assertLibraryUpload(locals.actor);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return Response.json({ error: "No file provided" }, { status: 400 });
  const folder = String(form.get("folderId") ?? "").trim();
  const title = String(form.get("title") ?? "").trim();
  const year = String(form.get("year") ?? "").trim();
  const saved = await uploadFile(locals.actor, {
    bytes: new Uint8Array(await file.arrayBuffer()),
    mime: file.type,
    filename: file.name,
    // Absent, not blank: a missing title means "name it after the file", and an
    // empty one is somebody clearing the box, which is a mistake worth saying so.
    ...(title ? { title } : {}),
    alt: String(form.get("alt") ?? ""),
    folderId: folder || null,
    // Number("199x") is NaN, which is not null and reaches the integer column
    // as a Postgres error — a typo should be a 400 here, not a 500.
    year: year && Number.isInteger(Number(year)) ? Number(year) : null,
    // No `id` here. It exists for the importer, and an uploader must not be
    // able to choose the uuid a live page already points at.
  });
  return Response.json(saved, { status: 201 });
});

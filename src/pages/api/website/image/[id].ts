import type { APIRoute } from "astro";

import { isUuid } from "../../../../lib/site-blocks.js";
import { getFileMetaForServing } from "../../../../services/site-media.js";
import { getObject } from "../../../../services/storage.js";
import { GET as serveDocument } from "../document/[id].js";
import { contentDisposition } from "../../../../lib/content-disposition.js";
import { PICTURE_MAX_BYTES } from "../../../../lib/large-pictures.js";
import { fileCacheControl, isPictureType } from "../../../../lib/site-files.js";

// Serve an image. PUBLIC: it appears on public pages, and an image that needed
// a session would break every one of them for a visitor.
//
// 🛑 THIS ADDRESS MAY NOT MOVE. It is written into stored page content and into
// live pages' HTML. The library behind it merged with the document library —
// one `site_files` table — and the address did not, which is the whole reason
// the merge could be done at all.
export const prerender = false;

export const GET: APIRoute = async (context) => {
  const { params } = context;
  // A mistyped id is Not Found, not a 500: `where id = 'abc'` is an ERROR in
  // Postgres, not an empty result.
  if (!isUuid(params.id)) return new Response("Not found", { status: 404 });
  const meta = await getFileMetaForServing(params.id);
  if (!meta) return new Response("Not found", { status: 404 });
  // A document, or a big picture, is sent from the document's address, whoever asked for
  // it here: limits set by address (a proxy's, a log's) then see it for what it is, and
  // members only is decided in one place.
  if (!isPictureType(meta.contentType) || meta.sizeBytes > PICTURE_MAX_BYTES) return context.redirect(`/api/website/document/${params.id}`, 302);
  // 🛑 A MEMBERS-ONLY PICTURE IS THE DOCUMENT ROUTE'S TO ANSWER. Handing the request
  // over, rather than repeating the check, means the two addresses cannot give
  // different answers: the same refusal, the same `private` cache header.
  if (meta.membersOnly) return serveDocument(context);
  const bytes = await getObject(meta.storageKey);
  if (!bytes) return new Response("Not found", { status: 404 });
  // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
  return new Response(bytes as unknown as BodyInit, {
    headers: {
      "content-type": meta.contentType,
      // nosniff, same as the document route: the declared type is the type.
      "x-content-type-options": "nosniff",
      // `inline` — it appears on pages. The filename is what a right-click-save
      // writes to disk, so it should be the name the Society gave the picture.
      "content-disposition": contentDisposition("inline", meta.filename),
      // The bytes at an id never change, but who may open them can (a folder
      // made members only), so never cached hard (lib/site-files.ts). Public
      // files only: a members-only one never reaches this line.
      "cache-control": fileCacheControl(false),
    },
  });
};

import type { APIRoute } from "astro";

import { memberGateHref } from "../../../../lib/member-gate.js";
import { NEWSLETTER } from "../../../../lib/modules.js";
import { isUuid } from "../../../../lib/site-blocks.js";
import { canReadMembersOnly, getFileMetaForServing } from "../../../../services/site-media.js";
import { fileCacheControl } from "../../../../lib/site-files.js";
import { streamObject } from "../../../../services/storage.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// Serve a published document. PUBLIC by default: a policy the Society
// publishes is published. A file in a MEMBERS-ONLY folder is the exception,
// the Circular archive and whatever the Society files that way.
//
// 🛑 THIS ADDRESS MAY NOT MOVE either: it is in stored page content and in
// links people hold. It and /api/website/image/<id> are two names for one
// lookup; the file's own content type decides what comes back.
export const prerender = false;

/**
 * Where to send somebody after they sign in: the page they were reading.
 *
 * 🛑 SAME-ORIGIN ONLY. `next` ends up in a redirect, so an unchecked Referer
 * makes this an open redirect that a phishing link can drive — arrive from
 * anywhere, get bounced to the Society's real sign-in form, and land back on the
 * attacker's page carrying whatever it wants to show. Falling back to the
 * archive page is the right failure: it is the page every one of these files is
 * listed on, and it explains what a reader needs to do.
 */
function returnTo(referer: string | null, origin: string): string {
  if (!referer) return NEWSLETTER.path;
  try {
    const url = new URL(referer);
    if (url.origin !== origin) return NEWSLETTER.path;
    return `${url.pathname}${url.search}`;
  } catch {
    return NEWSLETTER.path;
  }
}

export const GET: APIRoute = async ({ params, request, url, locals, redirect }) => {
  // A mistyped id is Not Found, not a 500: `where id = 'abc'` is an ERROR in
  // Postgres, not an empty result.
  if (!isUuid(params.id)) return new Response("Not found", { status: 404 });

  // 🛑 DECIDE BEFORE FETCHING. Reading the bytes and then refusing has still
  // read them, which on a 27 MB magazine issue is real work done for somebody
  // who turns out not to be allowed it.
  const meta = await getFileMetaForServing(params.id);
  if (!meta) return new Response("Not found", { status: 404 });

  if (meta.membersOnly && !(await canReadMembersOnly(locals.actor, meta.folderId))) {
    // 🛑 NEVER DEAD-END ON RAW API TEXT, the rule the journal galley follows.
    // Somebody who clicked "October 2017" in a list should get the sign-in page
    // and then their issue, not the word "Forbidden" in a blank tab; this address
    // opens in the browser's PDF viewer, where an error body renders as a broken
    // document.
    //
    // 🛑 AND SIGN-IN IS THE WRONG DOOR FOR SOMEBODY ALREADY THROUGH IT: /sign-in
    // bounces a signed-in visitor straight to /account, so a LAPSED member, the
    // reader this gate exists for, is sent to /membership instead.
    //
    // The destination and the `reason` both come from lib/member-gate.ts, the ONE
    // place that answers "refused, and already signed in?", shared with
    // components/site/PageBlocks.astro. `reason` is what keeps the sign-in form
    // from appearing out of nowhere for somebody who followed a held link.
    return redirect(memberGateHref(Boolean(locals.actor?.id), returnTo(request.headers.get("referer"), url.origin)), 303);
  }

  const stored = await streamObject(meta.storageKey);
  if (!stored) return new Response("Not found", { status: 404 });
  // `inline` so a PDF opens in the browser's viewer rather than landing in
  // Downloads — the filename still applies if the reader saves it.
  return new Response(stored.body, {
    headers: {
      "content-length": String(stored.size),
      "content-type": meta.contentType,
      // nosniff: what we say the file is, is what the browser treats it as —
      // never sniffed into something executable. Matters most for text types
      // (CSV) served inline.
      "x-content-type-options": "nosniff",
      "content-disposition": contentDisposition("inline", meta.filename),
      // 🛑 `private, no-store` on a members-only file. `public` invites a
      // shared cache to keep a copy and hand it to the next person, which would
      // undo the gate above without anything on this side going wrong; a public
      // one is cached briefly, as its access can change (lib/site-files.ts).
      "cache-control": fileCacheControl(meta.membersOnly),
    },
  });
};

import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { removeNavEntry } from "../../../../services/site-nav.js";

// Take one entry out of the tree: "Move to… → Other pages", the
// counterpart of the POST next door.
//
// 🛑 THE ID IS IN THE PATH. Some proxies and fetch polyfills drop a DELETE's
// body, and the failure is silent: the server answers "that entry has gone"
// about a row that is right there. `files/[id].ts` and `folders/[id].ts` are
// the house shape.
//
// The service refuses an entry with entries under it, and a heading
// (`removeNavEntry`).
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) =>
  Response.json({ tree: await removeNavEntry(locals.actor, params.id!) }),
);

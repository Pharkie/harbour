import type { APIRoute } from "astro";

import { sendDownload } from "../../../services/agent-links.js";

// A key's download link (services/agent-links.ts): the website as a zip, once.
// The token in the address is the whole of the authority, so it is on the
// signed-out list (lib/public-api.ts) and passes the Signed-in only gate
// (lib/site-offline.ts).
export const prerender = false;

export const GET: APIRoute = async ({ params }) => {
  const res = await sendDownload(params.token ?? "");
  res.headers.set("Cache-Control", "no-store");
  return res;
};

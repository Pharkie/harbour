import type { APIRoute } from "astro";

import { receiveUpload } from "../../../services/agent-links.js";

// A key's upload link (services/agent-links.ts): an agent sends a file's
// bytes here, once, with its Content-Type, and then calls `upload_file` with
// the upload_id. The token in the address is the whole of the authority, so
// it is on the signed-out list (lib/public-api.ts) and passes the Signed-in
// only gate (lib/site-offline.ts).
export const prerender = false;

export const POST: APIRoute = async ({ params, request }) => {
  const res = await receiveUpload(params.token ?? "", request);
  res.headers.set("Cache-Control", "no-store");
  return res;
};

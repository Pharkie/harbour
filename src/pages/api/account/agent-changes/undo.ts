import type { APIRoute } from "astro";

import { undoAgentChange } from "../../../../services/agent-record.js";
import { ServiceError } from "../../../../services/authz.js";

// Undo one change an AI agent made (services/agent-record.ts `undoAgentChange`),
// posted from /account/agents by the key's owner or a superadmin. A script on
// the page asks for JSON and shows the refusal on the change's row; without
// scripting the form posts and the page says which change it was.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const json = (request.headers.get("accept") ?? "").includes("application/json");
  if (!locals.actor?.id) return json ? Response.json({ error: "Sign in to Harbour to undo a change." }, { status: 401 }) : redirect("/sign-in?next=/account/agents", 303);
  const form = await request.formData();
  const id = String(form.get("id") ?? "");
  try {
    await undoAgentChange(locals.actor, id);
    return json ? Response.json({ undone: true }) : redirect(`/account/agents?undone=${encodeURIComponent(id)}`, 303);
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    return json ? Response.json({ error: e.message }, { status: e.code === "not_found" ? 404 : 409 }) : redirect(`/account/agents?refused=${encodeURIComponent(id)}`, 303);
  }
};

import type { APIRoute } from "astro";

import { assertPublicUpload, jsonRoute, ServiceError } from "../../../../services/authz.js";
import { listProposals, proposalPostGate, submitProposal } from "../../../../services/event-proposals.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";

// PROPOSE A SESSION — the public form on a conference event
// (docs/conference-proposals.md). Open to anybody while the call is:
// a signed-in person proposes as their own record, anybody else as a guest.
//
// Two callers, one route. The form's island posts with `Accept: application/json`
// and is answered in JSON, so a refused answer comes back to a form that still
// holds everything typed and every file chosen. With scripting off the same
// form posts natively and is answered with a 303 back to the page.
//
// 🛑 THE ORDER IS THE SECURITY. Everything above `request.formData()` is decided
// without reading the body: is there an open call, has this sender had their
// hour's worth, and does the request declare a size this form can take
// (docs/conventions.md, "An upload route authorises BEFORE it reads the body").
//
// 🛑 AND NOTHING HERE LOOKS AT THE ADDRESS A GUEST TYPED. Whether it belongs to
// a member is settled by the receipt, sent from a queue, so no answer this route
// gives, and no time it takes to give it, can say.
export const prerender = false;

/** Proposals one sender may post in an hour, keyed by address as the contact
 *  relay is. Counted before the body is read, so a refused post counts too:
 *  the form checks itself before it sends, so a person rarely spends more than
 *  one on the way to a sent proposal. */
const LIMIT = 10;
const WINDOW_SECONDS = 60 * 60;

export const POST: APIRoute = async ({ params, request, locals, clientAddress, redirect }) => {
  const eventId = params.id ?? "";
  const wantsJson = (request.headers.get("accept") ?? "").includes("application/json");

  const gate = await proposalPostGate(eventId);
  if (!gate) return wantsJson ? Response.json({ error: "not_found" }, { status: 404 }) : redirect("/events", 303);
  const page = `/events/${encodeURIComponent(gate.slug)}/propose`;
  // A guest already chose to go on as one; a refusal returns them to the form
  // rather than to the choice step in front of it.
  const guest = !locals.actor?.id;
  const answer = (status: number, body: Record<string, unknown>, query: string): Response => {
    if (wantsJson) return Response.json(body, { status });
    const q = [guest && !query.startsWith("sent") ? "as=guest" : "", query].filter(Boolean).join("&");
    return redirect(q ? `${page}?${q}` : page, 303);
  };

  // The page itself says the call has closed; there is nothing to add.
  if (!gate.open) return answer(409, { error: "closed", next: page }, "");
  if (!(await consume(`proposal:${clientIp(request, clientAddress)}`, LIMIT, WINDOW_SECONDS))) return answer(429, { error: "rate" }, "error=rate");
  try {
    assertPublicUpload(request, gate.maxBytes);
  } catch (err) {
    if (err instanceof ServiceError) return answer(413, { error: "too_large" }, "error=too_large");
    throw err;
  }

  const form = await request.formData();

  // Honeypot: a field people never see and bots fill. Answered exactly as a
  // real proposal is, so a bot learns nothing from the reply.
  if (String(form.get("company") ?? "").trim() !== "") return answer(200, { ok: true, proposalId: crypto.randomUUID(), next: `${page}?sent=1` }, "sent=1");

  const r = await submitProposal({ eventId, actor: locals.actor, getAll: (name) => form.getAll(name) });
  if (r.ok) return answer(200, { ok: true, proposalId: r.proposalId, next: `${page}?sent=1` }, "sent=1");
  if (r.reason === "closed") return answer(409, { error: "closed", next: page }, "");
  return answer(422, { errors: r.errors }, "error=invalid");
};

/** The proposals, for the reviewers. The service decides who that is. */
export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const list = await listProposals(locals.actor, params.id ?? "");
  return Response.json(list);
});

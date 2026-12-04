import type { APIRoute } from "astro";

import { readFeedbackPost } from "../../../../../lib/event-feedback.js";
import { feedbackShapeOf, submitFeedback } from "../../../../../services/event-feedback.js";

// A person's feedback on an event, from their form (src/pages/events/[slug]/
// feedback.astro). No sign-in needed: the signed link is the access, and a
// signed-in booker may answer without one. A plain form POST, answered with a
// 303 back to the form.
export const prerender = false;

export const POST: APIRoute = async ({ params, request, redirect, locals }) => {
  const form = await request.formData().catch(() => null);
  const slug = String(form?.get("slug") ?? "");
  const m = String(form?.get("m") ?? "");
  const t = String(form?.get("t") ?? "");
  const eventId = params.id ?? "";
  const { questions, sessions } = await feedbackShapeOf(eventId);
  const post = readFeedbackPost((name) => form?.getAll(name) ?? [], questions, sessions);
  const out = await submitFeedback(eventId, { sessionMemberId: locals.member?.id ?? null, m, t }, post, form?.get("anonymity"));
  const link = new URLSearchParams();
  if (m && t) {
    link.set("m", m);
    link.set("t", t);
  }
  const back = `/events/${encodeURIComponent(slug)}/feedback`;
  if (out.ok) link.set("sent", "1");
  else if ("errors" in out) {
    link.set("error", "invalid");
    link.set("missing", Object.keys(out.errors).join(","));
  }
  const q = link.toString();
  return redirect(q ? `${back}?${q}` : back, 303);
};

import type { APIRoute } from "astro";

import { cancelOwnTicket } from "../../../../services/events.js";

// A member cancels their OWN paid place from /account, inside the event's refund
// window; the refund is made at once. Form POST → 303 back with a flash. Gated on
// a signed-in actor; the service only ever touches a place the actor holds and paid
// for, and refuses it outside the window (services/events-cancel.ts, `cancelOwnTicket`).
export const prerender = false;

/** The flash /account shows for each answer (src/pages/account.astro). A second
 *  press (two tabs) finds the place already cancelled and the refund made, so
 *  it goes back with no notice: the page already shows the booking gone. */
function cancelFlash(res: Awaited<ReturnType<typeof cancelOwnTicket>>): string {
  if (res.ok && res.refundUnconfirmed) return "/account?booking=refund-unconfirmed";
  if (res.ok) return res.refunded ? "/account?booking=refunded" : "/account?booking=refund-owed";
  if (res.reason === "already") return "/account";
  if (res.reason === "not_refundable") return "/account?booking=closed";
  if (res.reason === "office_refund") return "/account?booking=office";
  return "/account?booking=error";
}

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account", 303);
  const form = await request.formData();
  return redirect(cancelFlash(await cancelOwnTicket(locals.actor, String(form.get("ticketId") ?? ""))), 303);
};

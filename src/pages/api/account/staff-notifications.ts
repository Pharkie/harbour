import type { APIRoute } from "astro";

import { STAFF_NOTIFICATION_KEYS } from "../../../lib/staff-notifications.js";
import { errorStatus, ServiceError } from "../../../services/authz.js";
import { setOwnStaffNotifications } from "../../../services/staff-notifications.js";

// Staff self-service: which work-queue emails they want. Plain form POST (works
// without JS) — an unticked box is simply absent, so the whole card is read as
// ticked-or-not and saved in one write.
//
// It is the STAFF MEMBER'S OWN choice and nobody else's: there is deliberately
// no way for an administrator to subscribe somebody, which is why this lives on
// /account/details beside their marketing preferences rather than on their
// record in the admin.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/details", 303);
  const form = await request.formData();
  const wanted = STAFF_NOTIFICATION_KEYS.filter((k) => form.get(`notify:${k}`) != null);
  // 🛑 A refusal is a 403, not a 500. `setOwnStaffNotifications` throws a
  // ServiceError for a kind the role may not hold, so nobody is left believing
  // they subscribed, and an uncaught throw out of a plain form handler is Astro's
  // error page. The page's form cannot produce one; a hand-made POST can, and it
  // gets the answer the rest of the API gives. Same shape as the 2FA routes next
  // door, the account's other non-`jsonRoute` handlers.
  try {
    await setOwnStaffNotifications(locals.actor, wanted);
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
  return redirect("/account/details?notifications=1#staff-notifications", 303);
};

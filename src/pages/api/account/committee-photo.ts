import type { APIRoute } from "astro";

import { setOwnCommitteePhoto } from "../../../services/committee.js";

// "Show my photo on the committee page", and nothing else: the member's own
// switch, posted from the photo card on /account/details. Staff never set it.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/details", 303);
  const form = await request.formData();
  // An unticked checkbox posts nothing, so absence is "off".
  await setOwnCommitteePhoto(locals.actor, form.get("showCommitteePhoto") === "on");
  return redirect("/account/details", 303);
};

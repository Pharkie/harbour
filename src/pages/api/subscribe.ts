import type { APIRoute } from "astro";

import { isSafeReturnPath } from "../../lib/site-routes.js";
import { enqueueAddressRequest } from "../../services/jobs.js";
import { checkSignup } from "../../services/mailing-list.js";
import { clientIp, consume } from "../../services/rate-limit.js";
import { trustedOrigin } from "../../lib/allowed-hosts.js";

// Public mailing-list sign-up. Form POST, no JavaScript, redirect back to the
// page it came from with a flag. Guests and signed-in members alike.
export const prerender = false;

// Only our own pages, so a crafted `next` cannot bounce someone off-site with a
// success message that looks like it came from us. The test moved to
// lib/site-routes.ts when /api/contact needed the same one.

export const POST: APIRoute = async ({ request, clientAddress, locals }) => {
  const origin = trustedOrigin(new URL(request.url));
  const form = await request.formData().catch(() => null);

  const rawNext = String(form?.get("next") ?? "/");
  const next = isSafeReturnPath(rawNext) ? rawNext : "/";
  const back = (flag: string) => `${origin}${next}${next.includes("?") ? "&" : "?"}${flag}#mailing-list`;

  if (!(await consume(`subscribe:${clientIp(request, clientAddress)}`, 10, 60 * 60))) return Response.redirect(back("subscribe=rate"), 303);

  // 🛑 A SIGNED-IN MEMBER IS NOT ASKED FOR WHAT THE SOCIETY HOLDS. The band
  // draws them a button and no fields, so a field the form does not carry is
  // taken from their own record. A field it does carry is used as typed: the
  // band falls back to the full form for a record with no name on it.
  const me = locals.member;
  const field = (name: string, own: string | undefined): string =>
    form?.has(name) ? String(form.get(name) ?? "") : (own ?? "");
  const result = checkSignup({
    email: field("email", me?.email),
    firstName: field("first_name", me?.firstName),
    lastName: field("last_name", me?.lastName),
    // Which form on which page, kept as the evidence of consent.
    source: `mailing-list:${next === "/" ? "home" : next.replace(/^\//, "")}`,
  });

  if (!result.ok) return Response.redirect(back(`subscribe=${result.reason}`), 303);
  // Whether anything is sent is the job's to decide (services/jobs.ts), so the
  // answer comes back as fast for an address on the list as for one that is not.
  await enqueueAddressRequest({ kind: "mailing-list", ...result.signup });

  // Deliberately the SAME flag whether a link was sent or they were already on
  // the list. Varying it would turn the form into a way to test whether a given
  // address belongs to someone the Society emails.
  return Response.redirect(back("subscribed=1"), 303);
};

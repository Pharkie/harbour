import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { archiveMember, reinstateMember } from "../../../../services/member-archive.js";
import { eraseInventory, eraseMember } from "../../../../services/member-erase.js";

// The record's FILING state: archive, reinstate, and the single-record erase.
//
// 🛑 One record at a time, and there is no array form (design Rev B §28). The
// service caps it too, but the rule is about what the API makes possible, not
// only what the UI offers. Do not add `ids: string[]` here: bulk destruction is
// out of the product on purpose, and a bigger job is a developer against the
// database with an Activity line after.
export const prerender = false;

const invoices = (found: string[]): string => `invoice${found.length === 1 ? "" : "s"} ${found.join(", ")}`;

/** GET — the erase inventory: what goes today, what is kept and why. Reading it
 *  is a people:write action (the service asserts), because it is the first step
 *  of erasing rather than a report. */
export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const inventory = await eraseInventory(locals.actor, params.id ?? "");
  if (!inventory) throw new ServiceError("not_found", "No such person.");
  return Response.json({ inventory });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const id = params.id ?? "";
  let body: { action?: string; reason?: string; typedName?: string } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }

  switch (body.action) {
    case "archive": {
      const r = await archiveMember(locals.actor, id, { reason: body.reason?.trim() || "Archived by staff" });
      // Say WHICH refusal it was. "No such person" for a live membership sends
      // staff looking for a missing record instead of telling them the thing
      // they can act on — end the membership first, then file it away.
      if (!r.ok && r.reason === "still_a_member")
        throw new ServiceError("invalid", "This person still has an active membership. Cancel it or wait for it to lapse, then archive.");
      if (!r.ok) throw new ServiceError("not_found", "No such person.");
      return Response.json({ ok: true });
    }
    case "reinstate": {
      // Restores the RECORD and nothing else — not the directory listing, not any
      // subscription. Both were consent, and consent does not resume because a
      // filing state changed (§29). The service is where that is guaranteed;
      // there is deliberately no flag here to ask for more.
      const r = await reinstateMember(locals.actor, id);
      if (!r.ok) throw new ServiceError("not_found", "No such person.");
      return Response.json({ ok: true });
    }
    case "erase": {
      if (typeof body.typedName !== "string") {
        throw new ServiceError("invalid", "Erasing needs the person's name typed to confirm.");
      }
      const r = await eraseMember(locals.actor, id, body.typedName);
      if (!r.ok) {
        // Distinguished on purpose: a mistyped name is a correctable mistake and
        // the dialog says so, while a missing record means someone else got there
        // first and the screen should stop pretending otherwise.
        if (r.reason === "name_mismatch") throw new ServiceError("invalid", "That name doesn't match the record.");
        if (r.reason === "still_a_member")
          throw new ServiceError("invalid", "This person still has an active membership. Cancel it or wait for it to lapse, then erase.");
        // Storage refused a file, so the service stopped before touching the
        // record. Trying again is safe.
        if (r.reason === "storage") {
          return Response.json({ error: "Their uploaded files couldn't be deleted, so the record hasn't been erased. Try again." }, { status: 503 });
        }
        if (r.reason === "paid_mid_erase") {
          const found = [
            r.unrecorded.length ? `Stripe has a payment from them that Harbour hadn't recorded (${invoices(r.unrecorded)}).` : "",
            r.running.length ? `They've paid for a period that hasn't ended yet (${invoices(r.running)}).` : "",
          ].filter(Boolean).join(" ");
          throw new ServiceError("invalid", `${found} Their subscription has been cancelled and they haven't been erased. Check it in Stripe, refund it if it's owed, then erase again.`);
        }
        if (r.reason === "stripe_off") {
          return Response.json({ error: "Stripe isn't connected, so their payments can't be ended and the record hasn't been erased." }, { status: 503 });
        }
        if (r.reason === "stripe") {
          return Response.json({ error: "Stripe wouldn't end their payments, so the record hasn't been erased. Try again." }, { status: 503 });
        }
        throw new ServiceError("not_found", "No such person.");
      }
      return Response.json({ ok: true, ...(r.mailchimpByHand ? { mailchimpByHand: r.mailchimpByHand } : {}), ...(r.keptFiles ? { keptFiles: r.keptFiles } : {}) });
    }
    default:
      throw new ServiceError("invalid", 'Say what to do: "archive", "reinstate" or "erase".');
  }
});

import type { APIRoute } from "astro";

import { removeOwnSupervisionConfirmation, uploadOwnSupervisionConfirmation } from "../../../../services/accreditation.js";

// Member self-service: attach (or remove) a written supervisor confirmation on one
// supervision arrangement — the offline alternative to the supervisor clicking the
// emailed link. Plain multipart HTML form (no JS), 303s back with a flash, mirroring
// the insurance-evidence route. `action=remove` removes. Ownership + the
// editable-status gate are enforced in the service.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // Before the body — ownership is still the service's call, but an anonymous
  // upload need not be read to be refused.
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/accreditation", 303);
  const form = await request.formData().catch(() => null);
  const submissionId = String(form?.get("submissionId") ?? "");
  const arrangementId = String(form?.get("arrangementId") ?? "");
  const year = String(form?.get("year") ?? "");
  const back = (q: string) => {
    const params = [year ? `year=${year}` : "", q].filter(Boolean);
    return redirect(`/account/accreditation${params.length ? `?${params.join("&")}` : ""}`, 303);
  };

  if (form?.get("action") === "remove") {
    const ok = await removeOwnSupervisionConfirmation(locals.actor, submissionId, arrangementId);
    return back(ok ? "saved=supervision-confirmation-removed" : "error=locked");
  }

  const file = form?.get("confirmation");
  if (!(file instanceof File) || file.size === 0) return back("error=supervision-cert-empty");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const r = await uploadOwnSupervisionConfirmation(locals.actor, submissionId, arrangementId, bytes, file.type, file.name);
  return back(r.ok ? "saved=supervision-confirmation" : `error=supervision-cert&reason=${r.reason}`);
};

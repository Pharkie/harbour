import type { APIRoute } from "astro";

import { removeOwnInsuranceEvidence, uploadOwnInsuranceEvidence } from "../../../../services/accreditation.js";

// Member self-service: attach (or remove) the professional-indemnity certificate
// on a submission. Plain multipart HTML form (no JS), 303s back with a flash —
// mirrors the CPD evidence + photo routes. `action=remove` removes (forms can't
// send DELETE). Ownership + the editable-status gate are enforced in the service.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // Before the body — ownership is still the service's call, but an anonymous
  // upload need not be read to be refused.
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/accreditation", 303);
  const form = await request.formData().catch(() => null);
  const submissionId = String(form?.get("submissionId") ?? "");
  const year = String(form?.get("year") ?? "");
  const back = (q: string) => {
    const params = [year ? `year=${year}` : "", q].filter(Boolean);
    return redirect(`/account/accreditation${params.length ? `?${params.join("&")}` : ""}`, 303);
  };

  if (form?.get("action") === "remove") {
    const ok = await removeOwnInsuranceEvidence(locals.actor, submissionId);
    return back(ok ? "saved=insurance-cert-removed" : "error=locked");
  }

  const file = form?.get("insuranceCertificate");
  if (!(file instanceof File) || file.size === 0) return back("error=insurance-cert-empty");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const r = await uploadOwnInsuranceEvidence(locals.actor, submissionId, bytes, file.type, file.name);
  return back(r.ok ? "saved=insurance-cert" : `error=insurance-cert&reason=${r.reason}`);
};

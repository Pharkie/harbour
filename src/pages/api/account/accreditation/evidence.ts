import type { APIRoute } from "astro";

import { removeOwnCpdEvidence, uploadOwnCpdEvidence } from "../../../../services/accreditation.js";

// Member self-service: attach (or remove) an evidence file on one CPD entry.
// Plain multipart HTML form (no JS), 303s back to /account/accreditation with a
// flash — mirrors the member photo route. A refusal's flash is a reason CODE,
// which the page turns into its sentence (`renewalUploadRefusal`); never the
// sentence itself. `action=remove` removes (forms can't send DELETE).
// Ownership + the editable-status gate are enforced in the service.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // 🛑 BEFORE THE BODY. The real rule here is ownership of the entry, which
  // cannot be decided until the form names it — but "is anyone signed in?" can,
  // and refusing an anonymous caller here is the difference between reading a
  // 10 MB upload and not. The service's ownership check is untouched.
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/accreditation", 303);
  const form = await request.formData().catch(() => null);
  const submissionId = String(form?.get("submissionId") ?? "");
  const entryId = String(form?.get("entryId") ?? "");
  const year = String(form?.get("year") ?? "");
  const back = (q: string) => {
    const params = [year ? `year=${year}` : "", q].filter(Boolean);
    return redirect(`/account/accreditation${params.length ? `?${params.join("&")}` : ""}`, 303);
  };

  if (form?.get("action") === "remove") {
    const ok = await removeOwnCpdEvidence(locals.actor, submissionId, entryId);
    return back(ok ? "saved=evidence-removed" : "error=locked");
  }

  const file = form?.get("evidence");
  if (!(file instanceof File) || file.size === 0) return back("error=evidence-empty");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const r = await uploadOwnCpdEvidence(locals.actor, submissionId, entryId, bytes, file.type, file.name);
  return back(r.ok ? "saved=evidence" : `error=evidence&reason=${r.reason}`);
};

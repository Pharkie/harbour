import type { APIRoute } from "astro";

import { removeOwnReflection, uploadOwnReflection } from "../../../../services/accreditation.js";

// Member self-service: upload (or remove) the five-year re-accreditation's
// personal reflection as one Word or PDF file. Plain multipart HTML form (no
// JS), 303s back with a flash, as the insurance certificate's route does.
// `action=remove` removes (forms can't send DELETE). Ownership, the editable
// status and the five-year kind are enforced in the service.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  // Before the body: ownership is still the service's call, but an anonymous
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
    const ok = await removeOwnReflection(locals.actor, submissionId);
    return back(ok ? "saved=reflection-removed" : "error=locked");
  }

  const file = form?.get("reflectionFile");
  if (!(file instanceof File) || file.size === 0) return back("error=reflection-empty");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const r = await uploadOwnReflection(locals.actor, submissionId, bytes, file.type, file.name);
  return back(r.ok ? "saved=reflection-file" : `error=reflection&reason=${r.reason}`);
};

import type { APIRoute } from "astro";

import {
  addOwnCpdEntry,
  addOwnSupervision,
  deleteOwnAccreditation,
  deleteOwnCpdEntry,
  deleteOwnSupervision,
  removeOwnSummaryYear,
  requestOwnSupervisorConfirmation,
  setOwnSummaryYear,
  startOwnAccreditation,
  submitOwnAccreditation,
  updateOwnAccreditation,
  updateOwnSupervision,
  uploadOwnCpdEvidence,
  type AccreditationPatch,
} from "../../../services/accreditation.js";
import { trustedOrigin } from "../../../lib/allowed-hosts.js";

// Member self-service write endpoint for the annual registration renewal. One
// action-dispatched POST (form-encoded, no JS required) mirroring the photo +
// password self-service routes: every branch 303s back to /account/accreditation
// with a flash param. Authorization is ownership, enforced in the service from
// locals.actor — a member can only ever touch their own open submission.
export const prerender = false;

const str = (v: FormDataEntryValue | null): string => (typeof v === "string" ? v.trim() : "");
const orNull = (v: FormDataEntryValue | null): string | null => str(v) || null;
const num = (v: FormDataEntryValue | null): number => Number(str(v)) || 0;
// Declarations are tri-state: a yes/no radio with no default. "yes"→true,
// "no"→false, anything else (unanswered)→null.
const triState = (f: FormData, k: string): boolean | null => {
  const v = f.get(k);
  return v === "yes" ? true : v === "no" ? false : null;
};

export const POST: APIRoute = async ({ locals, request, redirect }) => {
  // Before the body. `add-cpd` carries an evidence file, so this route reads
  // uploads too; ownership stays the service's call on every branch.
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/accreditation", 303);
  const actor = locals.actor;
  const form = await request.formData();
  const action = str(form.get("action"));
  const submissionId = str(form.get("submissionId"));
  // The submission's registration year travels back on the redirect so editing a
  // prior cycle keeps you on it (the page defaults to the current cycle).
  const year = str(form.get("year"));
  const back = (q: string) => {
    const params = [year ? `year=${year}` : "", q].filter(Boolean);
    return redirect(`/account/accreditation${params.length ? `?${params.join("&")}` : ""}`, 303);
  };

  switch (action) {
    case "start": {
      const view = await startOwnAccreditation(actor, year ? Number(year) : undefined);
      return redirect(`/account/accreditation${view ? `?year=${view.year}` : ""}`, 303);
    }

    case "save-ukcp": {
      // The first registration date is not the member's to give: it is the
      // UKCP register's, on the member record (services/members.ts).
      const patch: AccreditationPatch = {
        ukcpOtherColleges: orNull(form.get("ukcpOtherColleges")),
      };
      const ok = await updateOwnAccreditation(actor, submissionId, patch);
      return back(ok ? "saved=ukcp" : "error=locked");
    }

    case "save-insurance": {
      // The certificate is an attached file, uploaded through the
      // insurance-evidence route, not part of this patch. Whether the cover
      // includes online work is asked on a five-year re-accreditation only; the
      // service ignores it on an annual renewal.
      const patch: AccreditationPatch = {
        insuranceProvider: orNull(form.get("insuranceProvider")),
        insurancePolicyNo: orNull(form.get("insurancePolicyNo")),
        insuranceExpiry: orNull(form.get("insuranceExpiry")),
        insuranceCoversOnline: triState(form, "insuranceCoversOnline"),
      };
      const ok = await updateOwnAccreditation(actor, submissionId, patch);
      return back(ok ? "saved=insurance" : "error=locked");
    }

    case "save-hours": {
      const patch: AccreditationPatch = {
        privateClientHours: num(form.get("privateClientHours")),
        privateSupervisionProvidedHours: num(form.get("privateSupervisionProvidedHours")),
        privateSupervisionPeerHours: num(form.get("privateSupervisionPeerHours")),
        institutionName: orNull(form.get("institutionName")),
        institutionRole: orNull(form.get("institutionRole")),
        institutionalClientHours: num(form.get("institutionalClientHours")),
      };
      const ok = await updateOwnAccreditation(actor, submissionId, patch);
      return back(ok ? "saved=hours" : "error=locked");
    }

    case "save-declarations": {
      // A DETAIL BELONGS TO A "YES", AND GOES WHEN THE YES GOES.
      //
      // The detail box is hidden by CSS when the answer isn't Yes, and a
      // display:none input still posts its value, so without this a member who
      // answers Yes, writes a detail and then corrects to No would keep that
      // sentence on the record, invisible to them, for the five years the submit
      // text promises. Two of these questions are about criminal offences and
      // disciplinary findings.
      //
      // The officer's screen prints a detail only beside a Yes (MemberRenewal.tsx),
      // so this is about not holding it, not about display.
      const decl = (key: string, detailKey: string) => {
        const answer = triState(form, key);
        return { answer, detail: answer === true ? orNull(form.get(detailKey)) : null };
      };
      const complaints = decl("declComplaints", "declComplaintsDetail");
      const disciplined = decl("declDisciplined", "declDisciplinedDetail");
      const criminal = decl("declCriminal", "declCriminalDetail");
      const suspended = decl("declSuspended", "declSuspendedDetail");
      const patch: AccreditationPatch = {
        declComplaints: complaints.answer,
        declComplaintsDetail: complaints.detail,
        declDisciplined: disciplined.answer,
        declDisciplinedDetail: disciplined.detail,
        declCriminal: criminal.answer,
        declCriminalDetail: criminal.detail,
        declSuspended: suspended.answer,
        declSuspendedDetail: suspended.detail,
      };
      const ok = await updateOwnAccreditation(actor, submissionId, patch);
      return back(ok ? "saved=declarations" : "error=locked");
    }

    case "save-reflection": {
      // The five-year's reflection, typed; blank clears it. An uploaded file
      // is left alone. Not trimmed here beyond the ends: the paragraphs are
      // the member's.
      const text = form.get("reflection");
      const ok = await updateOwnAccreditation(actor, submissionId, { reflection: typeof text === "string" ? text : null });
      return back(ok ? "saved=reflection" : "error=locked");
    }

    case "save-summary-year": {
      // One of the five-year's four summary years, for a year Harbour holds no
      // renewal of the member's for: hours by category and the activity types.
      const ok = await setOwnSummaryYear(actor, submissionId, num(form.get("summaryYear")), {
        categoryAHours: num(form.get("categoryAHours")),
        categoryBHours: num(form.get("categoryBHours")),
        activityTypes: form.getAll("activityTypes"),
      });
      return back(ok ? "saved=summary-year" : "error=locked");
    }

    case "remove-summary-year": {
      const ok = await removeOwnSummaryYear(actor, submissionId, num(form.get("summaryYear")));
      return back(ok ? "saved=summary-year-removed" : "error=locked");
    }

    case "add-cpd": {
      const created = await addOwnCpdEntry(actor, submissionId, {
        activityType: num(form.get("activityType")),
        activityDate: orNull(form.get("activityDate")),
        hours: num(form.get("hours")),
        description: orNull(form.get("description")),
        evidence: null,
      });
      if (!created) return back("error=cpd");
      // One-step: attach the evidence file (if supplied) to the new entry.
      const file = form.get("evidence");
      if (file instanceof File && file.size > 0) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await uploadOwnCpdEvidence(actor, submissionId, created.entryId, bytes, file.type, file.name);
      }
      return back("saved=cpd");
    }

    case "delete-cpd": {
      const ok = await deleteOwnCpdEntry(actor, submissionId, str(form.get("entryId")));
      return back(ok ? "saved=cpd-removed" : "error=locked");
    }

    case "add-supervision": {
      const ok = await addOwnSupervision(actor, submissionId, {
        setting: str(form.get("setting")),
        supervisorName: str(form.get("supervisorName")),
        supervisorEmail: orNull(form.get("supervisorEmail")),
        supervisorPhone: orNull(form.get("supervisorPhone")),
        fromDate: orNull(form.get("fromDate")),
        toDate: orNull(form.get("toDate")),
        totalHours: num(form.get("totalHours")),
        frequency: str(form.get("frequency")),
      });
      return back(ok ? "saved=supervision" : "error=supervision");
    }

    case "update-supervision": {
      // The origin, because editing a confirmed supervision's hours, dates or
      // email asks the supervisor again (see updateOwnSupervision).
      const ok = await updateOwnSupervision(actor, submissionId, str(form.get("arrangementId")), {
        setting: str(form.get("setting")),
        supervisorName: str(form.get("supervisorName")),
        supervisorEmail: orNull(form.get("supervisorEmail")),
        supervisorPhone: orNull(form.get("supervisorPhone")),
        fromDate: orNull(form.get("fromDate")),
        toDate: orNull(form.get("toDate")),
        totalHours: num(form.get("totalHours")),
        frequency: str(form.get("frequency")),
      }, { baseUrl: trustedOrigin(new URL(request.url)) });
      return back(ok ? "saved=supervision" : "error=supervision");
    }

    case "delete-supervision": {
      const ok = await deleteOwnSupervision(actor, submissionId, str(form.get("arrangementId")));
      return back(ok ? "saved=supervision-removed" : "error=locked");
    }

    case "resend-supervision": {
      const origin = trustedOrigin(new URL(request.url));
      const res = await requestOwnSupervisorConfirmation(actor, submissionId, str(form.get("arrangementId")), { baseUrl: origin });
      if (!res) return back("error=locked");
      return back(res.emailed ? "saved=supervisor-emailed" : "error=supervisor-not-sent");
    }

    case "delete-draft": {
      // TYPE THE WORD. Most of the time this is not what someone meant to press,
      // and a draft holds insurance details, client hours, uploaded certificates
      // and the fitness-to-practise answers — so the confirmation is a word the
      // member has to type rather than a second button they can click through.
      // Checked here as well as in the form, because the form is not the control.
      if (str(form.get("confirm")).toLowerCase() !== "delete") return back("error=delete-unconfirmed");
      const result = await deleteOwnAccreditation(actor, submissionId);
      if (!result.ok) return back(`error=delete-${result.reason.replace(/_/g, "-")}`);
      return back("deleted=1");
    }

    case "submit": {
      // Pay first, then submit: with the fee owed, a complete renewal opens
      // Stripe Checkout and stays a draft until the payment settles. Paid, it
      // comes back through the claim route (accreditation/paid.ts), which
      // settles it at once; cancelled, it comes back to the draft as it was.
      // `{CHECKOUT_SESSION_ID}` is Stripe's own placeholder, filled on return.
      const origin = trustedOrigin(new URL(request.url));
      const yearQ = year ? `year=${year}&` : "";
      const result = await submitOwnAccreditation(actor, submissionId, {
        successUrl: `${origin}/api/account/accreditation/paid?${yearQ}session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/account/accreditation${year ? `?year=${year}` : ""}`,
      });
      if (!result) return back("error=locked");
      // Different noes. "Not yet" is not "not finished filling in". Codes
      // only: the page says when the cycle ends and what is missing from its
      // own reading of the renewal, never from text carried in its address.
      if (!result.ok && "notFinished" in result) return back("error=not-finished");
      if (!result.ok && "paymentUnavailable" in result) return back("error=payment-unavailable");
      if (!result.ok) return back("error=incomplete");
      if (result.status === "checkout") return redirect(result.url, 303);
      // An earlier Checkout for this fee was paid meanwhile: the page says
      // where the renewal stands, as it does back from paying.
      if (result.status === "paid") return back("paid=1");
      // No supervisor is emailed here: the submit gate needs every supervisor
      // confirmed already, so there is nobody left to ask.
      return back("submitted=1");
    }

    default:
      return back("error=unknown");
  }
};

import { useEffect, useRef, useState, type FormEvent } from "react";

import { proposalCoreFor, proposalErrors, readProposalPost } from "../../lib/conference-proposals";
import { requirementMark, type FormQuestion } from "../../lib/forms";
import { FormFields, OptionalMarkedNote } from "./FormFields";

/**
 * PROPOSE A SESSION — the public form on a conference event
 * (docs/conference-proposals.md). The questions are drawn by
 * `FormFields`, the same component the builder's preview uses, so the preview
 * the organisers checked is the form people meet.
 *
 * 🛑 IT WORKS WITH SCRIPTING OFF. Every control is a plain named input inside a
 * real multipart form, so before this island hydrates (or without it) the form
 * posts natively and the route answers with a redirect. Hydrated, it checks
 * itself with the same rules the server applies (lib/conference-proposals.ts)
 * and posts in the background, which is what keeps every typed answer and
 * every chosen file in place when something needs changing.
 *
 * 🛑 WHO IS PROPOSING: a signed-in person is shown their own name and email,
 * from their record, and is asked for neither. Anybody else has already chosen
 * to go on as a guest (the page's choice step) and types a name and email.
 * Nothing here, or in anything the server answers, depends on whether the
 * address typed belongs to a member.
 */

type Props = {
  eventId: string;
  questions: FormQuestion[];
  /** The signed-in person's own record. Null for a guest. */
  member: { name: string; email: string } | null;
  /** A refusal carried back by a no-script post (`?error=`). */
  initialError?: string | null;
};

const MESSAGES: Record<string, string> = {
  invalid: "Please check your answers and send the form again.",
  rate: "Too many proposals have been sent from here. Please try again later.",
  too_large: "Those files are too large to send together.",
  error: "Sorry, that didn’t send. Please try again.",
};
const messageFor = (code: string): string => MESSAGES[code] ?? MESSAGES.error!;

export default function ProposalForm({ eventId, questions, member, initialError }: Props) {
  const [mounted, setMounted] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(initialError ? messageFor(initialError) : null);
  const [sending, setSending] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => setMounted(true), []);

  const guest = member === null;
  const core = proposalCoreFor(guest);
  const who = core.filter((q) => q.key === "name" || q.key === "email");
  const session = core.filter((q) => q.key !== "name" && q.key !== "email");
  // Over everything this reader is asked, across both blocks below.
  const mark = requirementMark([...core, ...questions]);

  /** Take the reader to the first field that needs changing, in the order the
   *  form reads rather than the order the errors were found. */
  const focusFirst = (found: Record<string, string>) => {
    const first = [...(formRef.current?.querySelectorAll<HTMLElement>("[data-question]") ?? [])].find((el) => found[el.dataset.question ?? ""]);
    const control = first?.querySelector<HTMLElement>("input, textarea");
    control?.focus();
    first?.scrollIntoView({ block: "center" });
  };

  const showNotice = (text: string) => {
    setFormError(text);
    requestAnimationFrame(() => noticeRef.current?.focus());
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (sending) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    // The same reading and the same rules as the server. A refusal here costs
    // nobody an upload.
    const found = proposalErrors(questions, readProposalPost((name) => data.getAll(name), questions, guest), guest);
    setFormError(null);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      requestAnimationFrame(() => focusFirst(found));
      return;
    }
    setErrors({});
    setSending(true);
    try {
      const res = await fetch(form.action, { method: "POST", body: data, headers: { accept: "application/json" } });
      const body = (await res.json().catch(() => ({}))) as { next?: string; errors?: Record<string, string>; error?: string };
      if (body.next && (res.ok || res.status === 409)) {
        window.location.assign(body.next);
        return;
      }
      if (res.status === 422 && body.errors) {
        setErrors(body.errors);
        requestAnimationFrame(() => focusFirst(body.errors!));
      } else {
        showNotice(messageFor(body.error ?? "error"));
      }
    } catch {
      showNotice(messageFor("error"));
    }
    setSending(false);
  };

  return (
    <form
      ref={formRef}
      method="POST"
      action={`/api/events/${eventId}/proposals`}
      encType="multipart/form-data"
      // Hydrated, the form checks itself and says so beside each field, in
      // the house's words. Without scripting the browser's own checks are all
      // there is, so they stay on until then.
      noValidate={mounted}
      onSubmit={(e) => void onSubmit(e)}
      className="flex flex-col gap-8"
      data-proposal-form
      data-ready={mounted ? "" : undefined}
    >
      {mark === "optional" && <OptionalMarkedNote />}

      {formError && (
        <p ref={noticeRef} tabIndex={-1} role="alert" className="notice notice-danger text-small outline-none">
          {formError}
        </p>
      )}

      {/* WHO IS PROPOSING. One block, two states, as the booking panel has it
          (§85): a statement for somebody signed in, two fields for anybody
          else. */}
      <div className="flex flex-col gap-3 border-b border-dashed border-border pb-6" data-proposer>
        <span className="kicker">Who is proposing</span>
        {member ? (
          <p className="text-small leading-[1.45]">
            {member.name}
            <span className="block text-foreground-subtle">{member.email}</span>
          </p>
        ) : (
          <FormFields fixed={who} questions={[]} idPrefix="propose" errors={errors} mark={mark} />
        )}
      </div>

      <FormFields fixed={session} questions={questions} idPrefix="propose" errors={errors} mark={mark} />

      {/* Honeypot: a field people never see and bots fill (the contact relay's
          own, api/contact.ts). */}
      <input type="text" name="company" tabIndex={-1} autoComplete="off" className="hidden" aria-hidden="true" />

      <div>
        <button type="submit" className="btn btn-primary" disabled={sending}>
          {sending ? "Sending…" : "Send proposal"}
        </button>
      </div>
    </form>
  );
}

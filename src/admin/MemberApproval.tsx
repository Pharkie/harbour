import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import type { Me } from "./data";
import { inputCls } from "./field-styles";
import { RecField, RecRegion, RecSection } from "./record/parts";
import { can } from "../lib/capabilities";
import { longDate, longDayKey } from "../lib/format";
import { lastDayPaidKey } from "../lib/member-admin";

/**
 * ONE SCREEN, TWO ANSWERS: approve a free first year, or decline it in the
 * office's own words.
 *
 * A list of facts and two buttons, with no standfirst above it: the facts ARE
 * the explanation, and a paragraph telling the reader how to read a five-row
 * list is the thing docs/copy-style.md forbids.
 *
 * 🛑 WHAT IS BEING JUDGED IS WHAT THE APPLICANT TYPED. Everything else on this
 * screen is Harbour's own knowledge (the address is confirmed or it is not, the
 * name matches an existing record or it does not), and only the three answers
 * below are claims. They are set apart for that reason rather than sorted into
 * the list with the rest.
 *
 * 🛑 THREE ANSWERS, AND THE THIRD IS A ROUTE: the course, the institution, and
 * the registry's contact email. The registry address is a mailto, so the office
 * can follow up from this screen.
 *
 * The two buttons show at `person.membership` edit, and the service refuses
 * them below `people:write` (superadmin and registration admin, docs/roles.md).
 * The screen itself is a `person.membership` read, so the Registration officer
 * can see that somebody has applied and cannot decide it. The real lock is the
 * service.
 */

type Review = {
  memberId: string;
  name: string;
  email: string;
  emailVerifiedAt: string | null;
  application: {
    stage: string;
    course: string | null;
    institution: string | null;
    registryEmail: string | null;
    appliedAt: string;
    tierName: string;
    tierOffersFreeYear: boolean;
    tierArchived: boolean;
    freeUntil: string | null;
    declinedReason: string | null;
  };
  possibleMatches: { id: string; name: string; email: string }[];
};

const dateOf = (iso: string): string => longDate(new Date(iso));

export function MemberApproval({ me }: { me: Me }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [review, setReview] = useState<Review | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [declining, setDeclining] = useState(false);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  // Set only by "Keep the application open", so the effect below can tell the
  // way back from the first render — where `declining` is also false and
  // stealing focus would drag the reader off the top of a screen they have not
  // read yet.
  const backOut = useRef(false);
  // Granting or declining is a change to the membership (row 5).
  const canDecide = can(me.roles, "person.membership", "edit");

  // 🛑 A FAILED LOAD SAYS SO — the #447 class. `if (r.ok)` with no else, on a
  // page gated behind `!loaded`, is a spinner that never stops and a console
  // that says nothing.
  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/members/${id}/free-year`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setReview(((await r.json()) as { review: Review | null }).review);
      setError(null);
    } catch (e) {
      setError(`Couldn’t load this application: ${e instanceof Error ? e.message : "no response"}`);
    } finally {
      setLoaded(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // 🛑 PRESSING DECLINE UNMOUNTS THE BUTTON THAT WAS PRESSED, so focus would
  // fall to <body> and a keyboard user would lose their place. Focus goes where
  // the work now is: the reason, which is required, and which the applicant
  // reads verbatim.
  // 🛑 THE WAY BACK UNMOUNTS TOO: "Keep the application open" removes the block
  // it is in, so focus goes to Decline, the control that opened the block,
  // which is the focus-return every dialog on this admin makes
  // (docs/keyboard.md).
  useEffect(() => {
    if (declining) {
      reasonRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!backOut.current) return;
    backOut.current = false;
    declineRef.current?.focus({ preventScroll: true });
  }, [declining]);

  const decide = async (decision: "approve" | "decline") => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${id}/free-year`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decision === "decline" ? { decision, reason } : { decision }),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      // Back to the record either way: an approved application is a membership
      // and a declined one is gone, so there is nothing left on this screen to
      // look at. The record is where both outcomes are visible.
      navigate(`/people/${id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save that.");
      setBusy(false);
    }
  };

  if (!loaded || (!review && !error)) {
    return (
      <section className="px-7 py-7">
        {error ? (
          <p role="alert" className="text-ui-sm text-danger">{error}</p>
        ) : loaded ? (
          <p className="text-ui-sm text-foreground-subtle">
            There’s no application to review here.{" "}
            <Link to={`/people/${id}`} className="text-primary">Back to the record</Link>
          </p>
        ) : (
          <div className="text-ui-sm text-foreground-subtle">Loading…</div>
        )}
      </section>
    );
  }

  if (!review) {
    return (
      <section className="px-7 py-7">
        <p role="alert" className="text-ui-sm text-danger">{error}</p>
      </section>
    );
  }

  const granted = review.application.stage === "granted";
  const declined = review.application.stage === "declined";
  const decided = granted || declined;

  // 🛑 WHY APPROVE CANNOT WORK, STATED BEFORE THE PRESS, rather than a lit
  // button that is refused when pressed (on the seeded default the offer is
  // off, so this is the ordinary case). Each is a condition `approveFreeYear`
  // refuses on: keep the two in step, or the screen and the refusal disagree.
  const cannotApprove = review.application.tierArchived
    ? `${review.application.tierName} is archived, so nobody can be approved onto it.`
    : !review.application.tierOffersFreeYear
      ? `${review.application.tierName} does not offer a free first year, so this cannot be approved.`
      : !review.emailVerifiedAt
        ? "They haven’t confirmed their email address yet, so there’s nothing to approve."
        : null;

  return (
    <>
      <section className="border-b border-border px-7 py-5">
        <Link to={`/people/${id}`} className="text-ui-sm text-foreground-subtle no-underline hover:text-primary">
          ← Back to the record
        </Link>
        {/* 🛑 THE HEADING ASKS THE QUESTION; THE NAME IS A FACT UNDER IT. A
            screen whose only title is a person's name says nothing about what
            it is for.

            The TIER'S OWN NAME, not the word "student": the offer is a tick-box
            on every tier (docs/membership-tiers.md decision 20), so a heading
            with "student" typed into it would be wrong on the first tier that is
            not one. "Approve this Student member?", not "…Student member
            application?", a second name for the thing the whole screen already is.

            Once decided there is nothing to ask, so the heading is the name
            again: a question already answered is a heading that lies. */}
        <h1 className="mt-3 font-serif text-ui-page font-semibold">{decided ? review.name : `Approve this ${review.application.tierName}?`}</h1>
        {!decided && <p className="mt-1 text-ui-sm text-foreground-subtle">{review.name}</p>}
      </section>

      <section className="max-w-[720px] px-7 py-6">
        <RecRegion title="Free first year" />

        <RecField label="Email">
          <span>{review.email}</span>
          <span className={`tag ${review.emailVerifiedAt ? "tag-good" : "tag-warn"}`}>
            {review.emailVerifiedAt ? "Confirmed" : "Not confirmed"}
          </span>
        </RecField>
        <RecField label="Applying for">{review.application.tierName}</RecField>
        <RecField label="Applied">{dateOf(review.application.appliedAt)}</RecField>
        <RecField label="Also on file">
          {review.possibleMatches.length === 0 ? (
            <span className="text-foreground-subtle">Nobody else with this name</span>
          ) : (
            <span className="flex flex-wrap items-center gap-2.5">
              {review.possibleMatches.map((p) => (
                <Link key={p.id} to={`/people/${p.id}`} className="text-primary">
                  {p.name} · {p.email}
                </Link>
              ))}
            </span>
          )}
        </RecField>

        {/* Their own words, set apart from the facts above because these are the
            claims rather than anything Harbour knows. */}
        <div className="mt-5 border border-border bg-surface px-4 py-3">
          <RecSection>They say they are studying</RecSection>
          <dl className="flex flex-col gap-1.5">
            {(
              [
                ["Course", review.application.course],
                ["Institution", review.application.institution],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex items-baseline gap-3">
                <dt className="w-24 shrink-0 text-ui-xs text-foreground-subtle">{label}</dt>
                <dd className="m-0 text-ui-sm text-foreground">{value || <span className="text-foreground-subtle">They said nothing.</span>}</dd>
              </div>
            ))}
            <div className="flex items-baseline gap-3">
              <dt className="w-24 shrink-0 text-ui-xs text-foreground-subtle">Registry</dt>
              <dd className="m-0 text-ui-sm text-foreground">
                {review.application.registryEmail ? (
                  <a href={`mailto:${review.application.registryEmail}`} className="text-primary">
                    {review.application.registryEmail}
                  </a>
                ) : (
                  <span className="text-foreground-subtle">They said nothing.</span>
                )}
              </dd>
            </div>
          </dl>
        </div>

        {error && <p role="alert" className="mt-4 text-ui-sm text-danger">{error}</p>}

        {granted && (
          <p className="mt-5 text-ui-sm text-foreground-subtle">
            Approved. Their free year runs to {review.application.freeUntil ? longDayKey(lastDayPaidKey(new Date(review.application.freeUntil))) : "the anniversary"}.
          </p>
        )}

        {/* What was SENT, word for word. Staff answering the phone about a
            decline must not have to guess at what the applicant read. */}
        {declined && (
          <p className="mt-5 text-ui-sm text-foreground-subtle">Declined, and they were told: “{review.application.declinedReason}”</p>
        )}

        {!decided && cannotApprove && <p className="mt-5 text-ui-sm text-foreground-subtle">{cannotApprove}</p>}

        {!decided && canDecide && !declining && (
          <div className="mt-6 flex flex-wrap items-center gap-3">
            {/* DROPPED, not disabled, when the sentence above says why: a
                greyed-out button is a control the reader has to hover to
                understand, and the reason is already on the screen. Decline
                stays — an application the office cannot approve is exactly the
                one it may need to answer. */}
            {!cannotApprove && (
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void decide("approve")}>
                Approve
              </button>
            )}
            <button ref={declineRef} type="button" className="btn btn-secondary" disabled={busy} onClick={() => setDeclining(true)}>
              Decline
            </button>
          </div>
        )}

        {!decided && canDecide && declining && (
          <div className="mt-6 flex flex-col gap-3">
            {/* 🛑 THE REASON IS SENT TO THE APPLICANT VERBATIM, so the label says
                so. A decline they cannot answer is a decision nobody can defend
                a year later, which is why the field is required rather than
                offered. */}
            <label className="flex flex-col gap-1.5">
              <span className="text-ui-xs font-medium text-foreground-subtle">Why, in your own words: they receive this</span>
              <textarea ref={reasonRef} className={inputCls} rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn btn-primary" disabled={busy || reason.trim() === ""} onClick={() => void decide("decline")}>
                Decline and tell them
              </button>
              {/* Not "Cancel": beside "Decline and tell them" that reads as
                  cancelling the application (the applicant's membership) rather than
                  backing out of writing the refusal. This says which of the two it is. */}
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  backOut.current = true;
                  setDeclining(false);
                }}
              >
                Keep the application open
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

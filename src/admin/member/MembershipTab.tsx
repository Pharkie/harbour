import { Link } from "react-router-dom";

import { shortDate } from "../../lib/format";
import { FREE_YEAR_STAGE_LABEL } from "../../lib/free-year";
import { asFullRecord, offersAutoRenewalOff } from "../../lib/member-admin";
import { ukcpRegistrationLabel } from "../../lib/member-options";
import { supervisionDates } from "../../lib/registration-cycle";
import { AutoRenewalOff } from "../AutoRenewalOff";
import type { AdminMemberFull, Me, Member } from "../data";
import { MembershipFields } from "../MembershipFields";
import { RecField, RecRegion } from "../record/parts";
import { UkcpRegister } from "../record/UkcpRegister";
import { SaveButton } from "../SaveButton";
import { PendingTierMove, TierChange } from "../TierChange";
import { LoadError } from "../useLoad";
import type { RegionDrafts } from "./drafts";
import type { membershipFacts } from "./facts";
import { StaffNotes, type StaffNotesState } from "./StaffNotes";
import type { RecordAccess, RecordSave, PaymentRow, SetFull } from "./types";
import type { UkcpFile } from "./ukcp";

/** The Membership tab: the membership (edited as one region), the UKCP file,
 *  and the staff notes. */
export function MembershipTab({
  id,
  me,
  member,
  full,
  setFull,
  refetchFull,
  access,
  save,
  drafts,
  facts,
  canPayments,
  payments,
  paymentsError,
  canUkcpFile,
  ukcp,
  canNotes,
  notes,
}: {
  id: string | undefined;
  me: Me;
  member: Member;
  full: AdminMemberFull | null;
  setFull: SetFull;
  refetchFull: () => Promise<void>;
  access: RecordAccess;
  save: RecordSave;
  drafts: RegionDrafts;
  facts: ReturnType<typeof membershipFacts>;
  canPayments: boolean;
  payments: PaymentRow[] | null;
  paymentsError: string | null;
  canUkcpFile: boolean;
  ukcp: UkcpFile;
  canNotes: boolean;
  notes: StaffNotesState;
}) {
  const { edits, mayEdit, reads, seesField } = access;
  const { saving, saved, saveError, setSaveError, savePatch } = save;
  const { membershipHeadRef, membershipEditing, closeRegion, membershipDraft, setMembershipDraft } = drafts;
  const { tierLabel, paidTo, renewsOn, renewsHow } = facts;
  const { cpdHistory, cpdError, supConfirmations, supConfirmationsError, ukcpBusy, ukcpError, setUkcpRegistered } = ukcp;
  // The registration status on its own, for a role whose Edit… on Membership
  // it is not behind: the Registration officer (row 8, Edit).
  const setsUkcpAlone = edits("person.ukcp-status") && !mayEdit("person.membership");

  /** The member's most recent Gift Aid declaration, or null. §67: the row's
   *  second half is LOAD-BEARING — "Declared 02 May 2026 · See the declaration"
   *  must never collapse to "Gift Aid ✓", because declared still does not mean
   *  claimed (§45) and the link is how anyone checks. */
  const giftAid = (payments ?? []).find((p) => p.giftAidDeclaredAt) ?? null;
  /** Turn off auto-renewal, drawn on the Renews row and under the edit form's
   *  status picker (`offersAutoRenewalOff`). */
  const autoRenewalOff =
    full && offersAutoRenewalOff(me.roles, full) ? (
      <AutoRenewalOff memberId={full.id} name={full.name} renewalDate={full.renewalDate || null} actorName={me?.name} onDone={() => void refetchFull()} />
    ) : undefined;
  return (
    <>
      <RecRegion
        title="Membership"
        action={
          edits("person.membership") && full ? (
            <button
              type="button"
              ref={membershipHeadRef}
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSaveError(null);
                if (membershipEditing) closeRegion("membership");
                else setMembershipDraft(full);
              }}
            >
              {/* "Cancel", not "Done" — same reasoning as Contact
                  details (ContactTab). */}
              {membershipEditing ? "Cancel" : "Edit…"}
            </button>
          ) : undefined
        }
      />
      {!full ? (
        <div className="text-ui-sm text-foreground-subtle">Loading…</div>
      ) : membershipDraft ? (
        <div className="grid max-w-[680px] grid-cols-1 gap-4 sm:grid-cols-2">
          {/* Tier is read-only here: changing it has a price attached, and
              the Change-tier action beside it does that deliberately. */}
          {/* While Stripe collects, the action that ends it stands
              under the status picker, where the two endings would
              be. Done from here, the record re-reads and the form
              stays open with what was typed. */}
          <MembershipFields
            value={membershipDraft}
            onChange={(patch) => setMembershipDraft((d) => (d ? { ...d, ...patch } : d))}
            tierEditable={false}
            stripeCollects={full.stripeCollects}
            stripeAction={autoRenewalOff}
          />
          <div className="sm:col-span-2">
            <SaveButton
              saving={saving}
              saved={saved}
              onClick={() =>
                void savePatch({
                  // Not sent where the record carries no UKCP registration (the UKCP module off).
                  ...(seesField("ukcpRegistered") ? { ukcpRegistered: membershipDraft.ukcpRegistered } : {}),
                  storedStatus: membershipDraft.storedStatus,
                  renewalDate: membershipDraft.renewalDate,
                })
              }
            >
              Save membership
            </SaveButton>
            {saveError && <p role="alert" className="mt-2 text-ui-xs text-danger">{saveError}</p>}
          </div>
        </div>
      ) : (
        <>
          {seesField("tierSlug") && (
          <RecField
            label="Tier"
            action={edits("person.membership") && full.tierSlug ? <TierChange memberId={full.id} currentSlug={full.tierSlug} onDone={() => void refetchFull()} /> : undefined}
          >
            <div>
              {tierLabel ?? <span className="text-foreground-subtle">No tier</span>}
              {full.pendingTier && (
                <PendingTierMove memberId={full.id} toName={full.pendingTier.name} on={full.pendingTier.on} canEdit={edits("person.membership")} onDone={() => void refetchFull()} />
              )}
            </div>
          </RecField>
          )}
          {/* The country of the membership, for a role that reads it
              and not the address it sits beside on Contact details
              (the Emails admin: "tier, status, country"). Where the
              address placed them, else what was typed. */}
          {seesField("country") && !reads("person.contact") && (
            <RecField label="Country">{full.placedCountry || full.country || <span className="text-foreground-subtle">—</span>}</RecField>
          )}
          {/* 🛑 NO Status ROW HERE. STATUS IS STATED ONCE (§51), and
              the once is the identity chip at the top of the record,
              which is on screen whatever tab you are reading. A
              Membership tab looks like the natural home for it, but
              the chip never leaves, so a second copy can only ever
              agree redundantly or disagree alarmingly. The design's
              Membership tab is Tier, Paid to, Renews, Joined, UKCP
              registration, Gift Aid. */}
          {seesField("renewalDate") && (
          <RecField label="Paid to">
            {paidTo ? <span className="mono text-ui-sm">{paidTo}</span> : <span className="text-foreground-subtle">—</span>}
          </RecField>
          )}
          {/* Per-row, so it says the true word for this person (the
              /account precedent): a cancelled-but-paid-through
              membership ENDS on this date — "Renews · auto-renewing"
              would claim a renewal the member has switched off. */}
          {/* 🛑 AND THE ONE STATE WHERE "auto-renewing" IS A LIE. The
              renewal has been attempted and is waiting for the member
              to authenticate it with their bank (3D Secure,
              off-session) — so the money has not moved, no payment row
              exists to look at, and every other field on this record
              reads as a membership renewing normally. This row is the
              only place the office can be told why, which is what it
              needs when somebody rings up about a renewal that has not
              happened. The member's own account card and email carry
              the link; staff cannot authenticate for them. */}
          {seesField("renewalDate") && (
          <RecField
            label={member.ends ? "Ends" : "Renews"}
            action={autoRenewalOff}
          >
            {renewsOn ? (
              <span>
                <span className="mono">{renewsOn}</span>
                {renewsHow && <span className="text-foreground-subtle">{` · ${renewsHow.long}`}</span>}
              </span>
            ) : (
              // "—", not "Not set". An APPLICANT has no renewal date
              // because there is no membership yet, which is a
              // different thing from a membership whose date somebody
              // forgot to fill in, and "Not set" says the second. The
              // em dash is what Paid to and Joined already show either
              // side of this one, so the absence reads the same three
              // times instead of once as a job left undone.
              <span className="text-foreground-subtle">—</span>
            )}
          </RecField>
          )}
          {seesField("joined") && (
          <RecField label="Joined">
            <span className="mono">{full.joined || "—"}</span>
          </RecField>
          )}
          {/* 🛑 THE RECORD SHOWS THE APPLICATION; THE REVIEW SCREEN
              DECIDES IT. One press from here, and the same screen the
              People facet and the staff email both point at: three
              routes to one decision rather than three places it can be
              made differently. Absent entirely once it is granted: a
              decided application is a membership, and the rows above
              already describe one. */}
          {full.freeYearStage && full.freeYearStage !== "granted" && (
            <RecField
              label="Free first year"
              action={
                <Link to={`/people/${full.id}/approve`} className="btn btn-secondary btn-sm no-underline">
                  {full.freeYearStage === "declined" ? "Open…" : "Review…"}
                </Link>
              }
            >
              <span className={`tag ${full.freeYearStage === "declined" ? "" : "tag-warn"}`}>{FREE_YEAR_STAGE_LABEL[full.freeYearStage]}</span>
              {/* The claim, or the answer to it, whichever the office
                  would reach for. What somebody rings up about after a
                  decline is the sentence they were sent.

                  The claim is three answers, so the row names them in
                  the order they were asked and the review screen is where
                  they are laid out to be judged. The registry address is
                  last because it is the one nobody reads unless they are
                  checking. */}
              <span className="text-foreground-subtle">
                {full.freeYearStage === "declined"
                  ? full.freeYearDeclinedReason
                  : [full.freeYearCourse, full.freeYearInstitution, full.freeYearRegistryEmail].filter(Boolean).join(" · ")}
              </span>
            </RecField>
          )}
          {/* §135: THE SENTENCE COMES TO THE FIELD IT CORRECTS. This is
              the only place on the record the declaration is stated, so
              this is where the correction belongs. Its other home is
              under the phone's donation rows. */}
          {/* 🛑 THE HINT IS UNCONDITIONAL. §135 states it without
              condition: it is the hint on the Gift Aid field, which
              exists in both states. And a Gift Aid declaration can
              only arrive through the Stripe webhook, so a hint shown
              only beside a declaration would be a rule no test on
              this record can reach. */}
          {/* 🛑 THE SAME QUESTION AS THE FETCH IT READS
              (`canPayments`): asking a different one leaves a role
              holding one row and not the other on "…" for ever. */}
          {canPayments && (
          <RecField label="Gift Aid" hint="Declared Gift Aid is not claimed Gift Aid.">
            {giftAid ? (
              <span>
                <span>Declared <span className="mono">{giftAid.giftAidDeclaredAt}</span></span>
                <span className="text-foreground-subtle"> · </span>
                <Link to={`/donations/${giftAid.id}`}>See the declaration</Link>
              </span>
            ) : paymentsError ? (
              // The same sentence the Payments block is showing, and
              // deliberately NOT a second `role="alert"`: one failure
              // announces once, and this field is the quieter of the
              // two places it lands.
              <span className="text-ui-xs text-danger">{paymentsError}</span>
            ) : payments === null ? (
              // "Not declared" while the payments are still in flight
              // is a claim about HMRC paperwork made before looking.
              <span className="text-foreground-subtle">…</span>
            ) : (
              <span className="text-foreground-subtle">Not declared</span>
            )}
          </RecField>
          )}
          {/* §72: a field-level action is for an act that MOVES MONEY
              or CHANGES STANDING. UKCP registration is standing, so it
              keeps its own control; everything else on this tab is
              behind the one region-head Edit. No hint (§82): the label
              and the control say it. */}
          {seesField("ukcpRegistered") && (
          <RecField
            label="UKCP registration"
            action={
              setsUkcpAlone || cpdHistory.length > 0 ? (
                <div className="flex flex-col items-start gap-1.5">
                  {setsUkcpAlone && (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={ukcpBusy} onClick={() => void setUkcpRegistered(!full.ukcpRegistered)}>
                      {ukcpBusy ? "Saving…" : full.ukcpRegistered ? "Mark not registered" : "Mark registered"}
                    </button>
                  )}
                  {cpdHistory.length > 0 && <Link to={`/people/${id}/renewals/${cpdHistory[0]!.year}`} className="text-ui-xs text-primary no-underline hover:underline">Latest renewal</Link>}
                </div>
              ) : undefined
            }
          >
            <span className="tag">{ukcpRegistrationLabel(full.ukcpRegistered, full.registeredWith)}</span>
            <LoadError message={ukcpError} />
            {/* The tag comes off the member record and is still true;
                what failed is the list of years, and with it the route
                to the latest one. Absent, that action reads as a
                registrant who has never filed a renewal. */}
            <LoadError message={cpdError} />
          </RecField>
          )}
          {/* The UKCP register, for a registrant or anyone it is
              already loaded for: on every other record it would only
              say "Not set". */}
          {seesField("ukcpFirstRegistered") && (full.ukcpRegistered || full.ukcpFirstRegistered) && (
            <UkcpRegister
              memberId={full.id}
              firstRegistered={full.ukcpFirstRegistered}
              round={full.ukcpRound}
              editable={edits("person.ukcp-file")}
              onSaved={(m) => setFull(asFullRecord(m))}
            />
          )}
          {/* Supervision confirmations this person has GIVEN, from the
              emailed link. Each line is one sign-off at a point in
              time (whose hours, which period, the date confirmed),
              never a standing "supervises" relationship: the member
              may have changed supervisor since. Absent when there is
              none, like every row here that would only say "nothing".
              Each name opens the renewal the confirmation belongs to. */}
          {/* The route asserts the UKCP file, so the row asks the same:
              a role that opens the record without it never sees a load
              error here. */}
          {canUkcpFile && (supConfirmations.length > 0 || supConfirmationsError) && (
            <RecField label="Supervision confirmations">
              <LoadError message={supConfirmationsError} />
              {supConfirmations.length > 0 && (
                <ul className="flex w-full flex-col gap-1.5">
                  {supConfirmations.map((c) => (
                    <li key={c.arrangementId} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <Link to={`/people/${c.memberId}/renewals/${c.year}`} className="text-primary no-underline hover:underline">
                        {c.memberName}
                      </Link>
                      <span className="text-foreground-subtle">
                        {`${c.totalHours}h · ${supervisionDates(c.fromDate, c.toDate) ?? c.periodLabel} · confirmed ${shortDate(new Date(c.confirmedAt))}`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </RecField>
          )}
        </>
      )}

      {/* Staff notes, on Membership and shown (StaffNotes). */}
      {canNotes && <StaffNotes notes={notes} editable={edits("person.notes")} />}
    </>
  );
}

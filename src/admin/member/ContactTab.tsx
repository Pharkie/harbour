import { hasDistinctLegalName } from "../../lib/member-name";
import { CopyButton } from "../CopyButton";
import type { AdminMemberFull } from "../data";
import { MemberEmailPrefs } from "../MemberEmailPrefs";
import { PrivateContactFields } from "../PrivateContactFields";
import { AddressMapLinks } from "../record/AddressMap";
import { FoldGroup, RecField, RecFold, RecRegion } from "../record/parts";
import { SaveButton } from "../SaveButton";
import type { RegionDrafts } from "./drafts";
import { SignInRegion, type SignIn } from "./SignInRegion";
import type { RecordAccess, RecordSave } from "./types";

/** The Contact details tab: the contact details (edited as one region),
 *  email preferences, and Sign-in. */
export function ContactTab({
  id,
  full,
  access,
  save,
  drafts,
  signIn,
  narrowLedger,
  prefsOpen,
  setPrefsOpen,
  emailSummary,
  setEmailSummary,
}: {
  id: string | undefined;
  full: AdminMemberFull | null;
  access: RecordAccess;
  save: RecordSave;
  drafts: RegionDrafts;
  signIn: SignIn;
  narrowLedger: boolean;
  prefsOpen: boolean;
  setPrefsOpen: (open: boolean) => void;
  emailSummary: string | null;
  setEmailSummary: (summary: string | null) => void;
}) {
  const { reads, edits, seesField } = access;
  const { saving, saved, saveError, setSaveError, savePatch } = save;
  const { contactHeadRef, contactEditing, closeRegion, offeredTown, contactDraft, setContactDraft } = drafts;
  const postalAddress = full ? [full.address, full.addressLine2, full.town, full.postcode, full.country].filter(Boolean).join(", ") : "";
  return (
    <>
      {/* The address and telephone, and the name and email beside
          them: Home address and phone's region. A role that reads
          only the preferences below (the Emails admin) is not drawn
          a region of fields it was never sent. */}
      {reads("person.contact") && (
      <>
      <RecRegion
        title="Contact details"
        action={
          // `&& full`, like Membership's: the draft snapshots `full`,
          // so an Edit… clicked while the record is still loading
          // would be a silently lost click. No button until there is
          // a record to edit.
          edits("person.contact") && full ? (
            <button
              type="button"
              ref={contactHeadRef}
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSaveError(null);
                if (contactEditing) closeRegion("contact");
                else {
                  // A fresh edit owes nothing to the last one's
                  // lookup, so the exemption starts empty.
                  offeredTown.current = null;
                  setContactDraft(full);
                }
              }}
            >
              {/* 🛑 "Cancel", NOT "Done". Done reads as a commit, and
                  this button saves nothing: Save contact details, at
                  the foot of the form, is the only thing that does. A
                  warning on a button that reads like a commit still
                  leaves a button that reads like a commit; "Cancel"
                  cannot be misread. */}
              {contactEditing ? "Cancel" : "Edit…"}
            </button>
          ) : undefined
        }
      />
      {!full ? (
        <div className="text-ui-sm text-foreground-subtle">Loading…</div>
      ) : contactDraft ? (
        <div className="grid max-w-[680px] grid-cols-1 gap-4 sm:grid-cols-2">
          <PrivateContactFields
            identity
            value={contactDraft}
            onChange={(patch) => {
              // A typed town is the staff member's, not the lookup's,
              // so it stops being exempt from the dirty check.
              if ("town" in patch) offeredTown.current = null;
              // 🛑 Functional, here and in the resolver below. The
              // lookup replies several renders after the arrow that
              // handles it was authored, so spreading this render's
              // draft would write back a form from before the reply
              // and discard anything typed while it was in flight.
              setContactDraft((d) => (d ? { ...d, ...patch } : d));
            }}
            onPostcodeResolved={(town) => {
              // Only ever FILLS a blank; it never overwrites a town
              // the record holds or the staff member typed.
              if (!town || contactDraft.town.trim()) return;
              offeredTown.current = town;
              setContactDraft((d) => (d ? { ...d, town } : d));
            }}
          />
          <div className="sm:col-span-2">
            <SaveButton
              saving={saving}
              saved={saved}
              onClick={() =>
                void savePatch({ name: contactDraft.name, legalName: contactDraft.legalName, pronouns: contactDraft.pronouns, accessNeeds: contactDraft.accessNeeds, phone: contactDraft.phone, workEmail: contactDraft.workEmail, address: contactDraft.address, addressLine2: contactDraft.addressLine2, postcode: contactDraft.postcode, town: contactDraft.town, country: contactDraft.country })
              }
            >
              Save contact details
            </SaveButton>
            {/* A refused save must say so on the tab that made it:
                savePatch records why a save was refused. */}
            {saveError && <p role="alert" className="mt-2 text-ui-xs text-danger">{saveError}</p>}
          </div>
        </div>
      ) : (
        <>
          {/* The field is "Name" (§82): "Full name / Name on
              record" does not say which is which. The exception is
              "Legal name", and it is only a row WHEN IT DIFFERS: a
              distinction that applies to a minority is a
              disclosure, not a field. */}
          <RecField label="Name">{full.name}</RecField>
          {hasDistinctLegalName({ fullName: full.name, legalName: full.legalName }) && (
            <RecField label="Legal name">{full.legalName}</RecField>
          )}
          {/* Blank is the NORMAL state of pronouns and an empty one is
              not rendered — no "Not set" row, no placeholder (§67).
              Nothing in the interface ever guesses them. */}
          {full.pronouns && (
            <RecField label="Pronouns">
              <span>{full.pronouns}</span>
              <span className="tag">{full.pronounsPublic ? "Shown in Find a therapist" : "Private"}</span>
            </RecField>
          )}
          {/* §82 — the office sees it while writing to the member. The
              record is the ONE source: the attendee list reads this and
              never edits it, or a copy edited per event drifts from it
              and the venue gets the older answer. */}
          {/* 🛑 THE FULL LABEL, THE SAME ONE THE EDITOR AND THE MEMBER SEE.
              "Access needs" alone drops the half that most real answers
              are about ("email rather than telephone" is a communication
              need, not an access one), and one field would have two
              names two clicks apart. */}
          {full.accessNeeds && <RecField label="Access and communication needs">{full.accessNeeds}</RecField>}
          <RecField label="Email">
            <span className="min-w-0 truncate">{full.email}</span>
            <CopyButton value={full.email} what="email address" />
          </RecField>
          <RecField label="Telephone">
            {full.phone ? (
              <>
                <span>{full.phone}</span>
                <CopyButton value={full.phone} what="telephone number" />
              </>
            ) : (
              <span className="text-foreground-subtle">Not held</span>
            )}
          </RecField>
          <RecField label="Address">
            {postalAddress ? (
              <>
                <span className="min-w-0">{postalAddress}</span>
                <CopyButton value={postalAddress} what="address" />
                <AddressMapLinks address={postalAddress} point={full.placedAt ?? null} postcode={full.postcode} title="Home address" />
              </>
            ) : (
              <span className="text-foreground-subtle">Not held</span>
            )}
          </RecField>
          {/* Where the address PLACES them: the country (and UK
              nation) the geocoder said, which is what the rail, the
              map and the report file them under. Said beside the
              typed address rather than instead of it, so a mismatch
              is visible here and fixed by correcting the address.
              The typed country stands in when nothing placed.
              Membership's row, beside the address it comes from, so
              asked on its own. */}
          {seesField("country") && (
          <RecField label="Country">
            {full.placedCountry ? (
              <span>
                {[full.placedCountry, full.placedNation].filter(Boolean).join(" · ")} <span className="text-foreground-subtle">(from the address)</span>
              </span>
            ) : full.country ? (
              <span>{full.country}</span>
            ) : (
              <span className="text-foreground-subtle">Not held</span>
            )}
            {/* Why the address is NOT on the map, in the words of the
                "Addresses that could not be placed" report — the
                report sends the office here to fix it, so the record
                has to say the same thing. A caveat on a figure, not a
                note under a control. */}
            {full.unplacedReason && (
              <span className="ml-2 text-foreground-subtle">
                · Not on the map: {full.unplacedReason.toLowerCase()}
              </span>
            )}
          </RecField>
          )}
          {/* The listing's, so asked on its own: "Not held" over an
              address the role was not sent would be a statement. */}
          {seesField("workEmail") && <RecField label="Practice email">{full.workEmail || <span className="text-foreground-subtle">Not held</span>}</RecField>}
          {/* 🛑 NO "Mailings" ROW. Email preferences are on this
              tab, and a row above their fold would say the same
              thing in the same words ("4 of 4 on" over "4 of 4
              mailings on"): §45's one-£25-said-four-times, in
              miniature. The fold states the fact AND is the act
              that changes it (§132); a read-only row beside it
              would be a second statement that cannot be acted on.
              The design draws Mailings as a field and no prefs
              control; the control is ours, and the field would be
              its echo. */}
        </>
      )}
      </>
      )}

      {/* EMAIL PREFERENCES ARE ON CONTACT DETAILS because an act belongs
          with the facts it changes (§136), and these change how the member
          is reached.

          FOLDED, unlike staff notes: notes are a short list you read; this
          is four toggles you operate, and §46's test (does the closed state
          teach you anything) is answered by the summary. `keepMounted`
          because that summary comes from the child's own fetch.

          Drawn for whoever reads Emails and preferences, the Emails
          admin included, read-only where the role may not change
          them. And read-only on an archived record, not removed:
          what a member was subscribed to is often exactly what
          somebody opens an archived record to find out. */}
      {/* Where they are ALL the tab holds (the Emails admin, which
          reads them and not the contact details), they are the
          region, with its own head: one closed box on an otherwise
          empty tab teaches nothing. */}
      {reads("person.comms") && id && !reads("person.contact") && (
        <>
          <RecRegion title="Email preferences" />
          <MemberEmailPrefs memberId={id} editable={edits("person.comms")} />
        </>
      )}
      {reads("person.comms") && id && reads("person.contact") && (
        <div className="mt-6">
          <FoldGroup>
            <RecFold
              first
              keepMounted
              // 🛑 The same constraint as the history ledger's: below
              // ~600px the wide layout's fixed label track and count
              // leave the summary ~90px, clipping "4 of 4 mailings on"
              // to "4…". `narrow` stacks the label over the summary,
              // which is what fits (§47).
              narrow={narrowLedger}
              label="Email preferences"
              summary={emailSummary === null ? "…" : emailSummary === "off" ? "All mailings off" : `${emailSummary} mailings on`}
              count={emailSummary ?? "…"}
              open={prefsOpen}
              onToggle={setPrefsOpen}
            >
              <MemberEmailPrefs memberId={id} editable={edits("person.comms")} onSummary={setEmailSummary} />
            </RecFold>
          </FoldGroup>
        </div>
      )}

      {/* Sign-in: for whoever may change it, and removed rather than
          disabled while archived (SignInRegion). */}
      {edits("person.signin") && full && <SignInRegion full={full} signIn={signIn} />}
    </>
  );
}

import { useRef, useState } from "react";
import { Link } from "react-router-dom";

import { DIRECTORY_TIER_EXCLUDED_ADMIN } from "../../lib/directory-fields";
import { membershipsShown, registersShown, registerWords } from "../../lib/member-options";
import { practiceModeLabel, STAFF_LISTING_FIELD_LABELS, type AdminMemberFull } from "../data";
import { Dialog } from "../Dialog";
import { RecField, RecRegion } from "../record/parts";
import type { MemberPhoto } from "./photo";
import type { RecordAccess, RecordSave } from "./types";

/** The Find a therapist tab: what the public listing says, the photo it
 *  shows, and Unlist. The listing itself is edited on its own page. */
export function DirectoryTab({ id, full, access, save, photo }: { id: string | undefined; full: AdminMemberFull | null; access: RecordAccess; save: RecordSave; photo: MemberPhoto }) {
  const { edits } = access;
  const { saving, saveError, savePatch } = save;
  const { photoBusy, photoInputRef } = photo;
  /** The photo is row 1's: this Upload… and the one under the avatar press
   *  the one file input, so they ask one question. */
  const editsPhoto = edits("person.basic");
  const [unlisting, setUnlisting] = useState(false);
  const unlistBtnRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <RecRegion
        title="Find a therapist"
        action={edits("person.listing") ? <Link to={`/people/${id}/listing`} className="btn btn-secondary btn-sm no-underline">Edit…</Link> : undefined}
      />
      {!full ? (
        <div className="text-ui-sm text-foreground-subtle">Loading…</div>
      ) : (
        <>
          <RecField
            label="Status"
            action={
              // Same words as the listing page's own link, because it
              // is the same door: two labels for one destination is
              // how a reader ends up wondering whether they differ.
              // Not offered where the tier carries no listing: the
              // page 404s, and a link that breaks is a worse answer
              // than the fact printed underneath.
              full.directoryOptIn && full.directoryListingAllowed && full.slug ? (
                <a href={`/find-a-therapist/${full.slug}`} target="_blank" rel="noreferrer" className="text-ui-xs text-primary no-underline hover:underline">
                  View public listing ↗
                </a>
              ) : undefined
            }
          >
            <span className={`tag ${full.directoryOptIn && full.directoryListingAllowed ? "tag-good" : ""}`}>
              {full.directoryOptIn && full.directoryListingAllowed ? "Listed" : "Not listed"}
            </span>
          </RecField>
          <RecField
            label="Photo"
            action={
              editsPhoto ? (
                <button type="button" className="btn btn-ghost btn-sm" disabled={photoBusy} onClick={() => photoInputRef.current?.click()}>
                  {full.hasPhoto ? "Replace…" : "Upload…"}
                </button>
              ) : undefined
            }
          >
            {full.hasPhoto ? "Uploaded" : <span className="text-foreground-subtle">None uploaded</span>}
          </RecField>
          <RecField label="Registered with">
            {registersShown(full.registeredWith, { ukcpNumber: full.registeredWith.find((r) => r.body === "UKCP")?.number, ukcpRegistered: full.ukcpRegistered }).map(registerWords).join(" · ") || <span className="text-foreground-subtle">None</span>}
          </RecField>
          <RecField label="Member of">{membershipsShown(full.memberOf).map((m) => m.label).join(", ") || <span className="text-foreground-subtle">None</span>}</RecField>
          {/* 🛑 THE ANSWER, NOT THE COLUMN. `practiceModeLabel`
              is the editor's derivation (`practiceModeFrom`) in
              words, and it always answers: an empty
              `full.settings` means both, never "Not set", which
              the vocabulary says is never true. */}
          <RecField label="Practice">{[full.town, practiceModeLabel(full.settings)].filter(Boolean).join(" · ")}</RecField>
          {/* 🛑 THE LISTING'S OWN NAMES, the ones the member, the
              wizard and the public page use, turned to speak about
              the member, so the office and the member can discuss a
              record in the same terms. */}
          <RecField label={STAFF_LISTING_FIELD_LABELS.clientTypes}>
            {full.clientTypes.join(", ") || <span className="text-foreground-subtle">Not set</span>}
          </RecField>
          <RecField label={STAFF_LISTING_FIELD_LABELS.about}>
            {full.bio ? `${full.bio.trim().split(/\s+/).length} words` : <span className="text-foreground-subtle">Not written</span>}
          </RecField>
          {/* 🛑 UNLIST ONLY: only the member opts in
              (`updateMember` refuses anyone else). Unlisting stays,
              including a stored opt-in the tier no longer lists. */}
          {edits("person.listing") && full.directoryOptIn && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button ref={unlistBtnRef} type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => setUnlisting(true)}>
                Unlist…
              </button>
              {saveError && <span className="text-ui-xs text-danger">{saveError}</span>}
            </div>
          )}
          {/* The tier's answer, the one fact the office cannot see
              here and could act on: the lever is the tier's own
              setting. */}
          {!full.directoryListingAllowed && <p className="mt-3 text-ui-xs text-foreground-subtle">{DIRECTORY_TIER_EXCLUDED_ADMIN}</p>}
        </>
      )}

      {full && (
        <Dialog
          open={unlisting}
          onClose={() => setUnlisting(false)}
          title="Unlist from Find a therapist?"
          consequence="The entry comes off Find a therapist. The membership is unaffected."
          returnFocusRef={unlistBtnRef}
          actions={
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={saving}
                onClick={() => {
                  setUnlisting(false);
                  void savePatch({ directoryOptIn: false });
                }}
              >
                Unlist
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUnlisting(false)}>
                Keep the listing
              </button>
            </>
          }
        >
          <p className="text-ui-sm text-foreground-muted">
            {full.name} can list themselves again from their account.
          </p>
        </Dialog>
      )}
    </>
  );
}

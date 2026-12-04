import { useRef, useState } from "react";

import type { AdminMemberFull } from "../data";
import { Dialog } from "../Dialog";

/** The keys each region SAVES, and the list is the same one its Save button
 *  sends. Comparing only those means a field another region owns — or one the
 *  record refreshed underneath — cannot make this region look dirty. */
export const CONTACT_KEYS = ["name", "legalName", "pronouns", "accessNeeds", "phone", "workEmail", "address", "addressLine2", "postcode", "town", "country"] as const satisfies readonly (keyof AdminMemberFull)[];
export const MEMBERSHIP_KEYS = ["ukcpRegistered", "storedStatus", "renewalDate"] as const satisfies readonly (keyof AdminMemberFull)[];

/** The two edit regions' drafts, Contact details and Membership, and leaving
 *  one without saving. */
export function useRegionDrafts(full: AdminMemberFull | null) {
  /** One edit per tab (§52), not a "Change" link per field: six of those down a
   *  tab, each starting wherever its value stopped, are ragged controls.
   *
   *  🛑 The form edits a DRAFT, never `full`. `full` is what the read view
   *  states as fact, so fields bound to it would leave unsaved values on screen
   *  after an edit closed, until a refresh told a different story. Entering an
   *  edit snapshots `full`; Save sends the draft and re-reads; leaving discards
   *  it. */
  const [contactDraft, setContactDraft] = useState<AdminMemberFull | null>(null);
  const contactEditing = contactDraft !== null;
  const [membershipDraft, setMembershipDraft] = useState<AdminMemberFull | null>(null);
  const membershipEditing = membershipDraft !== null;
  /**
   * 🛑 LEAVING A REGION MUST NOT EAT WHAT YOU TYPED.
   *
   * The head button says **Cancel**, a word that cannot be read as a commit. When
   * the draft differs from the record it ASKS, so nothing goes without a sentence
   * saying it is about to. A CLEAN draft closes silently: there is nothing to
   * lose, and a confirmation nobody needs is its own defect.
   *
   * The same shape as the event record's (PR #232).
   */
  const [discardOpen, setDiscardOpen] = useState<null | "contact" | "membership">(null);
  /** The head button each region's dialog hands focus back to. Two refs because
   *  the two heads are on different TABS and only ever one is mounted — a
   *  `returnFocusRef` pointing at an unmounted button silently drops a keyboard
   *  user at the top of the document, which is what the note by MemberDetail's `filingReturnRef`
   *  is about. */
  const contactHeadRef = useRef<HTMLButtonElement>(null);
  const membershipHeadRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes when the discard dialog closes, whichever way it closed. */
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  /**
   * 🛑 THE TOWN THE POSTCODE OFFERED, WHICH THE STAFF MEMBER DID NOT TYPE.
   *
   * `PostcodeInput` looks up a complete postcode on MOUNT, not only on a
   * keystroke, and the record fills an empty town from the answer. So opening
   * Contact details on anyone with a postcode and no town puts a value in the
   * draft a second or so after the form appears, with nobody touching the
   * keyboard. Left in the dirty compare, a plain Edit…-then-Cancel would ask
   * about "what you have typed" when nothing was.
   *
   * Losing an offer costs nothing: the lookup runs again the next time the
   * region opens. Losing a TYPED town is what the discard check exists to
   * prevent, so this excuses the offered value only: the moment anything is
   * typed into the field, the exemption goes with it.
   */
  const offeredTown = useRef<string | null>(null);

  /** Whether a draft holds anything the record does not. A JSON compare, not a
   *  reference one: the draft is a fresh object the moment anything is typed.
   *  `town` carries the one exemption — see `offeredTown`. */
  const dirtyOn = (d: AdminMemberFull | null, keys: readonly (keyof AdminMemberFull)[]) =>
    d !== null &&
    full !== null &&
    keys.some((k) => {
      if (k === "town" && offeredTown.current !== null && d.town === offeredTown.current && !full.town.trim()) return false;
      return JSON.stringify(d[k]) !== JSON.stringify(full[k]);
    });

  /** Leave a region. Asks first if that would throw work away. */
  const closeRegion = (which: "contact" | "membership") => {
    const dirty = which === "contact" ? dirtyOn(contactDraft, CONTACT_KEYS) : dirtyOn(membershipDraft, MEMBERSHIP_KEYS);
    if (dirty) {
      setDiscardOpen(which);
      return;
    }
    if (which === "contact") setContactDraft(null);
    else setMembershipDraft(null);
  };

  return {
    contactDraft,
    setContactDraft,
    contactEditing,
    membershipDraft,
    setMembershipDraft,
    membershipEditing,
    discardOpen,
    setDiscardOpen,
    contactHeadRef,
    membershipHeadRef,
    keepEditingRef,
    offeredTown,
    closeRegion,
  };
}

export type RegionDrafts = ReturnType<typeof useRegionDrafts>;

/**
 * 🛑 THE CONFIRM THAT STOPS THE SILENT LOSS. It states what would go, in
 * the region's own words, and says where Save is, because a reader who
 * has just been told they are about to lose something needs the way to
 * keep it, not only the way out.
 *
 * 🛑 Discard first and Keep editing last, like every other confirm in the
 * admin: `.dialog-actions` stacks in authoring order on a phone, so LAST
 * is the bottom edge, where a thumb lands by accident (Rev B §23). Keep
 * editing is still the one the eye and the hand land on: rightmost on a desktop,
 * the thumb edge on a phone, and it takes INITIAL FOCUS, so the return-key
 * reflex from the keystroke that opened this keeps the work rather than
 * destroying it. Focus must never open on the destructive button (§23),
 * and here the destructive button is the accident the dialog exists to
 * prevent.
 */
export function DiscardDialog({ drafts }: { drafts: RegionDrafts }) {
  const { discardOpen, setDiscardOpen, setContactDraft, setMembershipDraft, keepEditingRef, contactHeadRef, membershipHeadRef } = drafts;
  if (!discardOpen) return null;
  return (
    <Dialog
      open
      onClose={() => setDiscardOpen(null)}
      title={discardOpen === "contact" ? "Discard your changes to Contact details?" : "Discard your changes to Membership?"}
      consequence={
        discardOpen === "contact"
          ? "What you have typed has not been saved. Save contact details, at the foot of the form, is what saves it."
          : "What you have typed has not been saved. Save membership, at the foot of the form, is what saves it."
      }
      initialFocusRef={keepEditingRef}
      returnFocusRef={discardOpen === "contact" ? contactHeadRef : membershipHeadRef}
      actions={
        <>
          <button
            type="button"
            className="btn btn-destructive btn-sm"
            onClick={() => {
              if (discardOpen === "contact") setContactDraft(null);
              else setMembershipDraft(null);
              setDiscardOpen(null);
            }}
          >
            Discard
          </button>
          <button type="button" ref={keepEditingRef} className="btn btn-ghost btn-sm" onClick={() => setDiscardOpen(null)}>
            Keep editing
          </button>
        </>
      }
    >
      {null}
    </Dialog>
  );
}

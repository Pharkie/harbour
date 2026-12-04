import { useEffect, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";

import { avatarColors } from "../../lib/avatar";
import { registersShort, registersShown } from "../../lib/member-options";
import { fileDropRef } from "../../lib/file-drop";
import { asFullRecord, type AdminMemberRecord } from "../../lib/member-admin";
import { CopyButton } from "../CopyButton";
import { initials, type AdminMemberFull, type Member } from "../data";
import { inputCls } from "../field-styles";
import { FilingMenu, type FilingItem } from "../record/FilingMenu";
import { ArchivedTag, StatusTag } from "../Shell";
import type { MemberPhoto } from "./photo";
import type { RecordAccess, SetFull } from "./types";

/**
 * The identity block at the top of the record: the photo and its controls, the
 * status chips, the name, the sign-in address (changed in place), and the two
 * record-level acts, Send a message and the Filing menu.
 */
export function IdentityBlock({
  id,
  member,
  full,
  setFull,
  access,
  photo,
  filingItems,
  filingBtnRef,
  messageBtnRef,
  setMessageOpen,
}: {
  id: string | undefined;
  member: Member;
  full: AdminMemberFull | null;
  setFull: SetFull;
  access: RecordAccess;
  photo: MemberPhoto;
  filingItems: FilingItem[];
  filingBtnRef: RefObject<HTMLButtonElement | null>;
  messageBtnRef: RefObject<HTMLButtonElement | null>;
  setMessageOpen: (open: boolean) => void;
}) {
  const { edits } = access;
  const { photoBtnRef, setLightbox, photoBust, photoInputRef, uploadPhoto, photoBusy, removePhoto, photoError } = photo;
  /** The photo is row 1's, and both its controls (under the avatar, and on
   *  Find a therapist) press the one file input, so they ask one question. */
  const editsPhoto = edits("person.basic");
  const emailInputRef = useRef<HTMLInputElement>(null);
  const [emailEditing, setEmailEditing] = useState(false);
  const [emailDraft, setEmailDraft] = useState("");
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);

  useEffect(() => {
    if (emailEditing) emailInputRef.current?.focus();
  }, [emailEditing]);

  /** Change the sign-in address. Its own PATCH, so it can't ride along with an
   *  unrelated profile save, and the whole record is re-read afterwards (the header
   *  and the list row both show the email). */
  const saveEmail = async () => {
    const email = emailDraft.trim();
    if (!email || emailBusy) return;
    setEmailBusy(true);
    setEmailError(null);
    try {
      const r = await fetch(`/api/members/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const d = (await r.json()) as { member?: AdminMemberRecord; error?: string };
      if (!r.ok || !d.member) throw new Error(d.error ?? `HTTP ${r.status}`);
      setFull(asFullRecord(d.member));
      setEmailEditing(false);
    } catch (e) {
      setEmailError(e instanceof Error ? e.message : "Couldn’t change the email address.");
    } finally {
      setEmailBusy(false);
    }
  };

  return (
    <section data-record-identity className="flex flex-col items-start gap-5 border-b border-border px-7 py-7 md:flex-row">
      {/* A photograph dropped on the avatar replaces it, as Add photo does. */}
      <div data-file-drop ref={fileDropRef} className="file-drop-quiet flex shrink-0 flex-col items-center gap-1.5">
        {full?.hasPhoto ? (
          /* Clickable so staff can actually SEE the person — the use case is
             recognising a member you're about to meet for the first time, which a
             64px circle doesn't serve. */
          <button
            ref={photoBtnRef}
            type="button"
            onClick={() => setLightbox(true)}
            className="rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            aria-label={`View a larger photo of ${member.name}`}
          >
            <img
              src={`/api/members/${member.id}/photo${photoBust ? `?v=${photoBust}` : ""}`}
              alt={member.name}
              className="h-16 w-16 cursor-zoom-in rounded-full object-cover"
            />
          </button>
        ) : (
          <div
            className="flex h-16 w-16 select-none items-center justify-center rounded-full font-serif text-ui-page font-semibold"
            style={{ background: avatarColors(member.id).bg, color: avatarColors(member.id).fg }}
          >
            {initials(member)}
          </div>
        )}
        {/* The headshot feeds the public directory (when opted in), so it's
            managed here on the record, right under the avatar it changes. */}
        {/* Hidden plumbing for the visible Add/Replace button below — kept out
            of the a11y tree (the button is the accessible control).

            NOT RENDERED AT ALL while archived, rather than hidden with a
            class: `display:none` leaves the control in the document, and the
            rule for an archived record is that the machinery to change it is
            gone, not merely out of sight. */}
        {editsPhoto && (
          <input
            ref={photoInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void uploadPhoto(f);
              e.target.value = "";
            }}
          />
        )}
        {editsPhoto && (
        <div className="flex gap-2 text-ui-xs">
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-foreground-subtle underline decoration-dotted underline-offset-2 hover:text-foreground disabled:opacity-50 pointer-fine:min-h-0"
            disabled={photoBusy || !full}
            onClick={() => photoInputRef.current?.click()}
          >
            {full?.hasPhoto ? "Replace photo" : "Add photo"}
          </button>
          {full?.hasPhoto && (
            <button
              type="button"
              className="inline-flex min-h-11 items-center text-foreground-subtle underline decoration-dotted underline-offset-2 hover:text-foreground disabled:opacity-50 pointer-fine:min-h-0"
              disabled={photoBusy}
              onClick={() => void removePhoto()}
            >
              Remove
            </button>
          )}
        </div>
        )}
        {photoError && (
          <span role="alert" className="max-w-[150px] text-center text-ui-xs text-danger">
            {photoError}
          </span>
        )}
      </div>
      <div className="flex-1">
        {/* 🛑 STATUS IS STATED ONCE (§51). This chip row holds IDENTITY: whether
            the record is live, whether it is filed away, and the committee post.
            No tier or renewal chip: TIER IS NOT IDENTITY, it is a thing you change,
            so it lives in the glance panel and is edited on the Membership tab. */}
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <StatusTag s={member.status} freeYearStage={member.freeYearStage} />
          {full?.filingState === "archived" && <ArchivedTag />}
          {/* The record STATES the committee post and does not offer to change
              it: the committee page owns appointments, being the only screen
              that can show whether a position is already held and whether it
              takes more than one person. The chip IS the link (§44).

              It carries hm-control because it is the only route to the
              committee record and needs a full tap target on a phone: a bare chip
              link is exactly what a sweep filtered on `button, a.hm-control` cannot
              see (§61). */}
          {full && full.committee.length > 0 && (
            <Link to="/committee" className="tag hm-control no-underline hover:text-primary">
              ★ {full.committee.map((c) => c.title).join(" · ")} ↗
            </Link>
          )}
        </div>
        {/* Name, then the two things that qualify WHICH person this is
            (their registers and where they are) at a size that reads as a
            qualifier rather than a second heading. */}
        <h1 className="text-ui-page font-semibold">
          {member.name}{" "}
          {full && registersShort(registersShown(full.registeredWith ?? [], { ukcpRegistered: full.ukcpRegistered })) && (
            <span className="font-sans text-ui font-normal text-foreground-subtle">· {registersShort(registersShown(full.registeredWith ?? [], { ukcpRegistered: full.ukcpRegistered }))}</span>
          )}
          {full?.town && <span className="font-sans text-ui font-normal text-foreground-subtle"> · {full.town}</span>}
        </h1>
        {/* The sign-in address, editable in place. It sits with the identity
            rather than in the profile form because changing it changes what the
            member signs in with: a typo here locks them out of their own account,
            so it takes a deliberate second click and shows what it is replacing. */}
        {emailEditing ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <input
              ref={emailInputRef}
              className={`${inputCls} w-[280px] text-ui-sm pointer-fine:h-8`}
              value={emailDraft}
              onChange={(e) => setEmailDraft(e.target.value)}
              onKeyDown={(e) => {
                // Escape stays on the input (a keydown handler on the wrapping
                // div would be an interactive element the keyboard can't reach);
                // the visible Cancel button is the way out from anywhere else.
                if (e.key === "Escape") setEmailEditing(false);
                if (e.key === "Enter" && emailDraft.trim() && emailDraft.trim() !== member.email) void saveEmail();
              }}
              aria-label="Sign-in email address"
            />
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-ui-xs"
              disabled={emailBusy || !emailDraft.trim() || emailDraft.trim() === member.email}
              onClick={() => void saveEmail()}
            >
              {emailBusy ? "Changing…" : "Change email"}
            </button>
            {/* A real button, not grey text: the way out of an edit has to look
                like a control, not a label beside the primary button. */}
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-ui-xs" onClick={() => setEmailEditing(false)}>
              Cancel
            </button>
            {/* No note beside the buttons: the address being replaced is on screen
                above. */}
          </div>
        ) : (
          <div className="mt-1.5">
            {/* Copy sits beside the address, Change on the line below: side by side,
                a one-click convenience and the control that changes what someone
                signs in with would read as a pair of equal options. */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui-sm text-foreground-muted">{member.email}</span>
              <CopyButton value={member.email} what="email address" />
            </div>
            {edits("person.basic") && (
              <button
                type="button"
                className="mt-1 inline-flex min-h-11 items-center text-ui-xs text-foreground-subtle underline decoration-dotted underline-offset-2 hover:text-foreground pointer-fine:min-h-0"
                onClick={() => {
                  setEmailDraft(member.email);
                  setEmailError(null);
                  setEmailEditing(true);
                }}
              >
                Change
              </button>
            )}
          </div>
        )}
        {emailError && <p role="alert" className="mt-1 text-ui-xs text-danger">{emailError}</p>}
      </div>
      {/* 🛑 NO SCREEN-LEVEL PRIMARY (§51, and RecIdentity's own note). A record
          has many small actions and no main one, and a primary up here would
          make one of them (the PUBLIC listing, say) look like the thing this
          screen is for. The listing's Edit sits in its tab's region head beside
          the fields it edits.

          WHAT IS HERE IS THE TWO RECORD-LEVEL ACTS (§139, §140), placed by what
          they act on: Send a message beside the ADDRESS it will use, Filing
          beside the STATUS CHIP, because export, archive, log a request and
          erase all change the record's state and the chip is the state. A
          single standing fact such as "Member since" belongs in the glance
          panel, not this column (§131). */}
      {/* Each act is its own row's: a message is Emails and preferences,
          filing is Record history and data requests. */}
      {full && (edits("person.comms") || edits("person.records")) && (
        <div className="relative flex shrink-0 flex-wrap items-center gap-2">
          {edits("person.comms") && (
            <button
              ref={messageBtnRef}
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setMessageOpen(true)}
            >
              Send a message…
            </button>
          )}
          {edits("person.records") && <FilingMenu subject={full.name} items={filingItems} triggerRef={filingBtnRef} />}
        </div>
      )}
    </section>
  );
}

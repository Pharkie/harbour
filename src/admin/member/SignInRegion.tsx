import { useRef, useState } from "react";

import { rolesLabel, type StaffRole } from "../../lib/capabilities";
import { asFullRecord, type AdminMemberRecord } from "../../lib/member-admin";
import { listedBecause } from "../../lib/suppression";
import { linkLifetime } from "../../lib/reset-links";
import { CopyButton } from "../CopyButton";
import type { AdminMemberFull, Me } from "../data";
import { Dialog } from "../Dialog";
import { AiAccessField } from "../record/AiAccessField";
import { HarbourAccessChange } from "../record/HarbourAccessChange";
import { RecField, RecRegion } from "../record/parts";
import type { useConfirm } from "../useConfirm";
import type { SetFull } from "./types";

type Confirm = ReturnType<typeof useConfirm>["confirm"];

/** Sign-in's acts: the two reset-link routes, turning two-factor off, and
 *  Harbour access. Held by the record so a result stays on screen across a
 *  change of tab. */
export function useSignIn(id: string | undefined, setFull: SetFull, confirm: Confirm) {
  const [roleBusy, setRoleBusy] = useState(false);
  const [roleMsg, setRoleMsg] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [sendResetOpen, setSendResetOpen] = useState(false);
  /** The send confirmation's opener. `Dialog` returns focus to it when `open`
   *  flips to false, whichever way the dialog was left, so every way out sets
   *  `sendResetOpen` false and none focuses by hand. */
  const sendResetRef = useRef<HTMLButtonElement>(null);
  const closeSendReset = () => setSendResetOpen(false);
  const [tfaBusy, setTfaBusy] = useState(false);
  const [tfaMsg, setTfaMsg] = useState<string | null>(null);
  /**
   * Issue a reset link. `send` mails it to the address on file; `copy` puts it
   * on the clipboard for a member email can't reach — a wrong address, a filter
   * eating the mail, somebody on the telephone.
   *
   * 🛑 The link is never rendered into the page and never enters the URL. It
   * goes clipboard → staff, and nowhere a screenshot or a browser history can
   * keep it.
   *
   * 🛑 ONE CALL PER ACT. The send confirmation (SendResetDialog) closes and then calls this
   * once; the service writes the `member.password_reset_link` audit row, so a
   * dialog that fired on both open and confirm would put two in the trail for
   * one email — and the trail is the whole safety story of these two routes.
   */
  /** The copy route: issue a link and hand it to the CopyButton, which puts
   *  it on the clipboard and says so. */
  const copyResetLink = async (): Promise<string> => {
    setPwMsg(null);
    const r = await fetch(`/api/members/${id}/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ route: "copy" }) });
    const d: { ok?: boolean; error?: string; link?: string | null } = await r.json();
    if (!r.ok || !d.ok || !d.link) throw new Error(d.error ?? "Couldn’t create a reset link.");
    return d.link;
  };
  const resetLink = async (route: "send") => {
    setPwBusy(true);
    setPwMsg(null);
    try {
      const r = await fetch(`/api/members/${id}/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ route }) });
      const d: { ok?: boolean; error?: string; emailed?: boolean; withheld?: boolean; unconfirmed?: boolean; suppressed?: "bounce" | "complaint" | "manual" | null; email?: string; purpose?: "reset" | "set-password" } = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      // A failed send must not read as sent: staff would leave the member on
      // the phone waiting for mail that never comes. The link was still
      // issued, so the copy control beside it is the way through.
      const refused = d.suppressed ? `${d.email} ${listedBecause(d.suppressed)}, so nothing was sent to it.` : null;
      setPwMsg(refused ? `${refused} Use Copy password reset link instead.` : d.withheld ? "Email is limited to staff here, so nothing was sent. Use Copy password reset link instead." : d.emailed ? `✓ Reset link emailed to ${d.email}. Expires in ${linkLifetime(d.purpose ?? "reset")}.` : d.unconfirmed ? "Not confirmed as sent. Ask them whether it arrived before sending another." : "Couldn’t send the link. Use Copy password reset link instead.");
    } catch (e) {
      setPwMsg(e instanceof Error ? e.message : "Couldn’t create a reset link.");
    } finally {
      setPwBusy(false);
    }
  };
  const reset2fa = async () => {
    if (
      !(await confirm({
        title: "Reset this member’s two-factor",
        facts: ["They sign in with their password alone until they set it up again."],
        confirmLabel: "Reset two-factor",
        cancelLabel: "Leave it on",
      }))
    )
      return;
    setTfaBusy(true);
    setTfaMsg(null);
    try {
      const r = await fetch(`/api/members/${id}/2fa-reset`, { method: "POST" });
      const d: { ok?: boolean; error?: string } = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setTfaMsg("✓ Two-factor reset.");
    } catch (e) {
      setTfaMsg(e instanceof Error ? e.message : "Couldn’t reset two-factor.");
    } finally {
      setTfaBusy(false);
    }
  };

  const changeRoles = async (roles: StaffRole[]) => {
    setRoleBusy(true);
    setRoleMsg(null);
    try {
      const r = await fetch(`/api/members/${id}/role`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ roles }) });
      const d = (await r.json()) as { member?: AdminMemberRecord; error?: string };
      if (!r.ok || !d.member) throw new Error(d.error ?? `HTTP ${r.status}`);
      setFull(asFullRecord(d.member));
      setRoleMsg("Access updated.");
    } catch (e) {
      setRoleMsg(e instanceof Error ? e.message : "Couldn’t change the role.");
    } finally {
      setRoleBusy(false);
    }
  };

  return { roleBusy, roleMsg, changeRoles, pwBusy, pwMsg, sendResetOpen, setSendResetOpen, sendResetRef, closeSendReset, tfaBusy, tfaMsg, copyResetLink, resetLink, reset2fa };
}

export type SignIn = ReturnType<typeof useSignIn>;

/**
 * SIGN-IN IS ON CONTACT DETAILS (§137), not Membership. THE LOGIN
 * IS NOT A MEMBERSHIP FACT: a lapsed member keeps their sign-in,
 * and a non-member contact (`filing_state: contact`, §29) can
 * have one. What it is tied to is the email address, which is on
 * this tab and is stated as the thing she signs in with.
 *
 * 🛑 EVERY VALUE HERE IS A FACT, NOT A CONTROL (§142). "Set",
 * "Off" and "Enabled" on their own read as things you press, and
 * a tag around one adds the shape of a button. A date cannot be
 * pressed; neither can "Not set up" or "None". Where the fact is
 * an absence, the absence is named rather than the switch
 * position. The act is the button beside it, and there is at
 * most one per field (§52).
 *
 * For whoever may change sign-in (superadmin): its facts come
 * with its acts. Removed rather than disabled while archived: an
 * archived record's machinery is gone, not dimmed.
 */
export function SignInRegion({ full, signIn }: { full: AdminMemberFull; signIn: SignIn }) {
  const { sendResetRef, pwBusy, setSendResetOpen, copyResetLink, pwMsg, reset2fa, tfaBusy, tfaMsg, roleBusy, changeRoles, roleMsg } = signIn;
  return (
    <div className="mt-8">
      <RecRegion title="Sign-in" />
      <RecField label="Signs in with">
        <span className="min-w-0 truncate">{full.email}</span>
      </RecField>
      <RecField
        label="Password"
        action={
          // The two reset-link routes (#209).
          // 🛑 The link itself must never reach the DOM or the URL:
          // it opens the account. Copy writes straight to the
          // clipboard, and nothing here renders it.
          //
          // 🛑 THE TWO ARE NOT PEERS. SEND is the default because
          // it puts nothing credential-equivalent in staff hands,
          // and copy is the fallback for when email cannot reach
          // the member. So send comes first and copy, Harbour's
          // copy control, sits under it.
          //
          // Only send is confirmed. Copy is already a deliberate
          // act (its whole purpose is to hand the link over), and
          // a sheet in front of it would be a second click on
          // something nobody reaches for by accident. Send is the
          // one that leaves before you can change your mind.
          //
          // Both labels name the LINK, so nobody has to infer what
          // is being sent.
          //
          // 🛑 aria-disabled, not `disabled`, while busy: each keeps
          // focus while its request runs (the send dialog hands
          // focus back to its opener), and a disabled button drops
          // focus to <body>. The guard in each handler refuses the
          // press.
          <span className="flex flex-col items-start gap-1">
            <button
              ref={sendResetRef}
              type="button"
              className="btn btn-ghost btn-sm text-left aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              onClick={() => {
                if (!pwBusy) setSendResetOpen(true);
              }}
              aria-disabled={pwBusy}
            >
              {pwBusy ? "Working…" : "Send password reset link"}
            </button>
            {/* Harbour's copy control (CopyButton). The link is
                fetched at the moment of copying and never drawn. */}
            <CopyButton value={copyResetLink} what="password reset link" label="Copy password reset link" />
          </span>
        }
      >
        {/* 🛑 "Last changed" ONLY WHEN SOMETHING RECORDED IT. The
            date is the latest `auth.password_set` audit row; there
            is no last-changed column, and `auth_credentials.
            createdAt` is when the credential was FIRST made, so
            falling back to it would assert a change that never
            happened. An older member genuinely has no record, and
            naming that absence is §142's own instruction. */}
        {full.passwordChangedAt ? (
          <span>Last changed <span className="mono">{full.passwordChangedAt}</span></span>
        ) : (
          <span className="text-foreground-subtle">No change recorded</span>
        )}
        {pwMsg && <span className="text-ui-xs text-foreground-muted">{pwMsg}</span>}
      </RecField>
      <RecField
        label="Two-factor"
        action={
          // Nothing here turns two-factor ON — only the member's own
          // device can. The act exists for the locked-out case, so
          // it appears only when there is something to turn off.
          full.twoFactorSince ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={reset2fa} disabled={tfaBusy}>
              {tfaBusy ? "Turning off…" : "Turn off…"}
            </button>
          ) : undefined
        }
      >
        {full.twoFactorSince ? (
          <span>On, since <span className="mono">{full.twoFactorSince}</span></span>
        ) : (
          <span className="text-foreground-subtle">Not set up</span>
        )}
        {tfaMsg && <span className="text-ui-xs text-foreground-muted">{tfaMsg}</span>}
      </RecField>
      <RecField
        label="Harbour access"
        action={<HarbourAccessChange roles={full.roles} busy={roleBusy} onChange={(r) => void changeRoles(r)} />}
      >
        {/* "None" is the answer to the question the label asks,
            with no qualifier: one would restate the rest of the
            region (§142). */}
        {full.roles.length === 0 ? (
          <span className="text-foreground-subtle">None</span>
        ) : (
          <span>{rolesLabel(full.roles)}</span>
        )}
        {roleMsg && <span className="text-ui-xs text-foreground-muted">{roleMsg}</span>}
      </RecField>
      {/* Staff only: members get no keys yet. Keyed on the record so a
          role change that ends staff access redraws it. */}
      {full.roles.length > 0 && <AiAccessField key={full.id} memberId={full.id} name={full.name} initial={full.aiAccess} />}
    </div>
  );
}

/**
 * Send is confirmed; copy is not (the reasoning sits with the controls).
 * An accidental-click guard, so no typed confirmation — nothing is
 * disclosed here and nothing is destroyed, a wrong click just mails the
 * member a link they did not ask for and kills any link already out.
 *
 * 🛑 THE TOKEN IS NOT IN THIS DIALOG. It does not exist yet: the service
 * mints it when the send actually runs, which is what keeps a link off
 * the screen of a staff member who only opened the sheet to read it.
 */
export function SendResetDialog({ full, me, signIn }: { full: AdminMemberFull; me: Me; signIn: SignIn }) {
  const { sendResetOpen, closeSendReset, sendResetRef, pwBusy, setSendResetOpen, resetLink } = signIn;
  return (
    <Dialog
      open={sendResetOpen}
      onClose={closeSendReset}
      size="confirm"
      title="Send a password reset link"
      // Not a restatement of the title: what the title cannot say is WHICH
      // address it leaves for. How long the link lasts depends on whether the
      // member has a password yet, so the result line states it once sent.
      consequence={`The email goes to ${full.email}.`}
      returnFocusRef={sendResetRef}
      auditLine={me?.name ? `Recorded in Activity as ${me.name}` : "Recorded in Activity"}
      actions={
        <>
          <button
            type="button"
            className="btn btn-primary"
            disabled={pwBusy}
            onClick={() => {
              // Close, THEN issue: the result lands in the Password field
              // behind the sheet.
              setSendResetOpen(false);
              void resetLink("send");
            }}
          >
            Send the link
          </button>
          <button type="button" className="btn btn-ghost" onClick={closeSendReset}>
            Don’t send it
          </button>
        </>
      }
    >
      {null}
    </Dialog>
  );
}

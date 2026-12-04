import { ORG_DOMAIN } from "../lib/org";
import { SaveButton } from "./SaveButton";
import { SettingsSubPage } from "./SectionNav";
import { EmailsSidebar } from "./SectionRails";
import { ChoiceField, SettingsField } from "./settingsFields";
import { SEND_COUNTDOWN_LABEL, SEND_COUNTDOWN_OPTIONS, type SendCountdownSeconds } from "../lib/send-countdown";
import { lbl } from "./field-styles";
import type { SettingsView } from "./data";
import { useSettings } from "./useSettings";

// Email sender configuration, an Emails-section sub-page.
//
// 🛑 THE MAILBOX IS EDITABLE, THE DOMAIN IS NOT. SES only sends from a domain the
// Society has verified, so an address anywhere else is mail that silently never
// leaves. The office picks the part before the @; Harbour appends the verified
// domain. That constraint is the whole reason the address is not a free-text
// field, and it is worth a line on screen because the alternative is somebody
// typing an address and wondering why nothing sends.
//
// Both fields are read by the send path: services/settings.ts
// configuredSenderHeader().
export function EmailSettings() {
  const { settings: s, setSettings, error, saving, saved, msg, save } = useSettings();
  const wrap = (children: React.ReactNode) => (
    <SettingsSubPage backTo="/emails" backLabel="Emails" title="Email settings" rail={<EmailsSidebar />}>
      {children}
    </SettingsSubPage>
  );
  if (error) return wrap(<p className="text-ui text-danger">Couldn’t load settings: {error}</p>);
  if (s === null) return wrap(<p className="text-ui text-foreground-subtle">Loading…</p>);

  const setEmail = (k: keyof SettingsView["email"], v: string) => setSettings((c) => (c ? { ...c, email: { ...c.email, [k]: v } } : c));
  return wrap(
    <>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <SettingsField label="From name" value={s.email.fromName} onChange={(v) => setEmail("fromName", v)} />
        <MailboxField
          value={s.email.fromLocal}
          onChange={(v) => setEmail("fromLocal", v)}
        />
      </div>
      {/* 🛑 THE UNDO WINDOW ON A LIVE SEND, and it is a control because how
          long the office gets to change its mind is the Society's call, not a
          constant somebody has to deploy past. Four radios rather than a
          number box: the useful distinctions are coarse, and 47 seconds is
          not one of them.

          🛑 AND NOTHING UNDER IT. The four options ARE the explanation. What
          Off really means (no `starting` state, no Send now, no Cancel) is in
          lib/send-countdown.ts and in `sendCampaign`, which is where anybody
          who needs it will be.

          Its own row, not the two-column grid above: a four-option radio group
          beside a text field reads as a caption on that field. */}
      <div className="mt-5">
        <ChoiceField
          label="Delay before a live send"
          name="bulk-send-countdown"
          value={s.email.bulkSendCountdownSeconds}
          options={SEND_COUNTDOWN_OPTIONS.map((o) => ({ value: o, label: SEND_COUNTDOWN_LABEL[o] }))}
          onChange={(n: SendCountdownSeconds) => setSettings((c) => (c ? { ...c, email: { ...c.email, bulkSendCountdownSeconds: n } } : c))}
        />
      </div>
      <div className="mt-5 flex items-center gap-3">
        {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
        <SaveButton saving={saving} saved={saved} onClick={() => save(s)}>Save email settings</SaveButton>
      </div>
    </>,
  );
}

/** The From address, as a mailbox name with the domain fixed beside it. A plain
 *  text field would invite an address on a domain SES cannot send from. */
function MailboxField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className={lbl}>From address</span>
      <span className="flex items-stretch">
        <input
          className="field w-full rounded-r-none text-ui-sm"
          value={value}
          spellCheck={false}
          autoCapitalize="off"
          aria-label="Mailbox name, before the @"
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="mono flex items-center rounded-r border border-l-0 border-border bg-recessed px-2.5 text-ui-xs text-foreground-subtle">@{ORG_DOMAIN}</span>
      </span>
      {/* The @domain is drawn as a locked affix on the field, which says it is
          fixed without a sentence saying so. It is the domain verified with
          SES; mail from any other would bounce. */}
    </label>
  );
}

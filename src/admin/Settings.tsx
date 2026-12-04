import { useRef, useState } from "react";
import { Link } from "react-router-dom";

import { ExportDatabaseDialog } from "./ExportDatabaseDialog";
import { ExportJournalDialog } from "./ExportJournalDialog";
import { ExportWebsiteDialog } from "./ExportWebsiteDialog";
import { SaveButton } from "./SaveButton";
import { UkcpRenewalsSetting } from "./UkcpRenewalsSetting";
import { moduleOn } from "../lib/modules";
import { CountField, SettingsField } from "./settingsFields";
import type { SettingsView } from "./data";
import { useSettings } from "./useSettings";

// Central settings — cross-cutting org config ONLY: the Society's own details.
// Per-section settings (committee, institutions, events, membership
// tiers, journal, email) live in their owning sections — see docs/harbour-ia.md.

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-border px-7 py-6">
      <h2 className="mb-4 font-serif text-ui-section font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Settings() {
  const { settings: s, setSettings, error, saving, saved, msg, save } = useSettings();
  const [exportOpen, setExportOpen] = useState(false);
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const [journalExportOpen, setJournalExportOpen] = useState(false);
  const journalExportButtonRef = useRef<HTMLButtonElement>(null);
  const [websiteExportOpen, setWebsiteExportOpen] = useState(false);
  const websiteExportButtonRef = useRef<HTMLButtonElement>(null);

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load settings: {error}</div>;
  if (s === null) return <div className="p-10 text-ui text-foreground-subtle">Loading settings…</div>;

  const setSociety = (k: keyof SettingsView["society"], v: string) => setSettings((c) => (c ? { ...c, society: { ...c.society, [k]: v } } : c));

  return (
    // A `<div>`: `Shell` already wraps every route in `<main id="admin-main">`,
    // so a `<main>` here is a second landmark inside the first (SectionNav.tsx).
    <div className="flex flex-1 flex-col">
      <div className="flex flex-col gap-1 border-b border-border px-7 py-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-serif text-ui-page font-semibold">Settings</h1>
        </div>
        <div className="flex items-center gap-3">
          {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
          <SaveButton saving={saving} saved={saved} onClick={() => save(s)}>Save settings</SaveButton>
        </div>
      </div>

      <Section title="Society">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <SettingsField label="Name" value={s.society.name} onChange={(v) => setSociety("name", v)} />
          <SettingsField label="Registered charity no." value={s.society.charityNo} onChange={(v) => setSociety("charityNo", v)} />
          {/* THE GATE for the whole Gift Aid feature. Empty = not configured, and
              then no donation form anywhere collects a declaration and Reports
              show nothing claimed — we don't ask people to make a statement about
              their own tax position when we have no means to file it. */}
          <SettingsField
            label="HMRC Gift Aid reference"
            value={s.giftAid.hmrcReference}
            onChange={(v) => setSettings((c) => (c ? { ...c, giftAid: { hmrcReference: v } } : c))}
            hint="Blank: no declaration is collected."
          />
          <SettingsField label="Registered address" value={s.society.address} onChange={(v) => setSociety("address", v)} />
          {/* The public Contact page shows this email. The per-topic
              mailboxes (membership, journal, events) are fixed in code and
              this box does not reach them. */}
          <SettingsField label="Contact email" value={s.society.email} onChange={(v) => setSociety("email", v)} />
        </div>
      </Section>

      {/* Records and retention (design Rev B §24): two numbers the Society
          owns. NOTHING DESTRUCTIVE BELONGS ON THIS PAGE — bulk destruction is
          not in the interface (§28), and erasing is a per-record action behind
          a named-confirmation dialog. */}
      <Section title="Records and retention">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <CountField
            label="Archive former members after"
            value={s.records.autoArchiveAfterMonths}
            unit="months"
            onChange={(n) => setSettings((c) => (c ? { ...c, records: { ...c.records, autoArchiveAfterMonths: n } } : c))}
          />
          {/* §31/§36: the Society asserts this number, not a developer. The
              policy lives in Outline (the staff docs, STAFF_DOCS_URL,
              "Retention policy — how long we keep what"), still a draft not yet
              agreed by Exco. */}
          <CountField
            label="Keep financial records for"
            value={s.records.retentionYears}
            unit="years"
            onChange={(n) => setSettings((c) => (c ? { ...c, records: { ...c.records, retentionYears: n } } : c))}
            hint="The erase dialog states this number to members as fact."
          />
        </div>
      </Section>

      {/* The equality monitoring survey, which members see as "Membership
          survey" between the Submit and the confirmation when they join or
          renew. Off until the trustees settle its lawful basis and retention:
          the answers are special-category data. Off stops the asking only; the
          answers already held stay, and the Equality monitoring report reads
          them. Superadmin, like everything on this screen, and audited. */}
      <Section title="Equality monitoring">
        <label className="flex items-start gap-2 text-ui-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={s.membership.equalitySurveyEnabled}
            onChange={(e) => setSettings((c) => (c ? { ...c, membership: { ...c.membership, equalitySurveyEnabled: e.target.checked } } : c))}
          />
          <span>Show the membership survey when members join or renew</span>
        </label>
      </Section>

      {/* The UKCP renewals switch (lib/ukcp-renewals.ts). Here and not under
          People because it crosses sections: the member's account, People,
          Reports, System emails, the reminder job and the agent's tools. Off
          or Testers only takes the renewal feature away from everyone else;
          the UKCP register on each record stays. Superadmin, like everything
          on this screen, and audited. Not drawn where the UKCP module is off
          (lib/modules.ts). */}
      {moduleOn("ukcp") && (
        <Section title="UKCP renewals">
          <UkcpRenewalsSetting
            mode={s.ukcpRenewals.mode}
            testers={s.ukcpRenewals.testers}
            onChange={(next) => setSettings((c) => (c ? { ...c, ukcpRenewals: next } : c))}
          />
        </Section>
      )}

      {/* Add-ons are cross-cutting (they connect Harbour itself to an outside
          service), so they belong here rather than in one section. A heading
          and one control, nothing between them. Activity and Staff access are
          read, not set, so they are Reports (the System group). */}
      <Section title="Add-ons">
        <Link to="/settings/add-ons" className="btn btn-ghost px-3 py-1.5 text-ui-xs no-underline">
          Manage add-ons
        </Link>
      </Section>

      {/* Export data (docs/data-export.md). Cross-cutting — it is the whole
          platform, not one section — so unlike every other export it has
          nowhere else to live.

          🛑 The heading says what the controls do and presumes nothing about
          why: exports get taken for an audit, an accountant, a committee paper
          or a backup far more often than for a migration.

          🛑 Nothing destructive belongs on this page (see "Records and
          retention" above), and this destroys nothing. It is here because it
          owns no single record, and it is NOT drawn as a danger zone, which
          would mislabel the risk (§28/§32). The weight is in the dialog, where
          somebody reads it. */}
      {/* Every export together. The section-owned settings rule is about a
          section's CONFIGURATION, and an export is not configuration. "Can we
          leave?" is one question, and a trustee asking it should find every
          answer in one place rather than touring the sections. Configure
          journal links here. */}
      {/* No standfirst. Each button names exactly what it produces, and the
          dialog behind it says what is in it (docs/copy-style.md).

          The labels stay short; each dialog lists the actual files. No
          "database" in the first, because it reads as a SQL dump, which is the
          one thing this deliberately is not (docs/data-export.md). */}
      <Section title="Export data">
        <div className="flex flex-wrap gap-2">
          <button
            ref={exportButtonRef}
            type="button"
            className="btn btn-ghost px-3 py-1.5 text-ui-xs"
            onClick={() => setExportOpen(true)}
          >
            Export the membership records
          </button>
          {moduleOn("journal") && (
            <button
              ref={journalExportButtonRef}
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-ui-xs"
              onClick={() => setJournalExportOpen(true)}
            >
              Export the journal
            </button>
          )}
          {/* The website export belongs here for the same reason: "can we leave?"
              is one question. Beside "New page" on Website → Pages it would read
              as a page action rather than an export of the whole site.

              🛑 A BUTTON opening a dialog, like its neighbours, not a link to the
              route: a bare link downloads on the press and builds for seconds
              before the browser says anything. No typed confirmation, which guards
              personal data and has nothing to guard here. */}
          <button
            ref={websiteExportButtonRef}
            type="button"
            className="btn btn-ghost px-3 py-1.5 text-ui-xs"
            onClick={() => setWebsiteExportOpen(true)}
          >
            Export the website
          </button>
        </div>
      </Section>

      <ExportDatabaseDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        returnFocusRef={exportButtonRef}
      />
      <ExportJournalDialog
        open={journalExportOpen}
        onClose={() => setJournalExportOpen(false)}
        returnFocusRef={journalExportButtonRef}
      />
      <ExportWebsiteDialog
        open={websiteExportOpen}
        onClose={() => setWebsiteExportOpen(false)}
        returnFocusRef={websiteExportButtonRef}
      />
    </div>
  );
}

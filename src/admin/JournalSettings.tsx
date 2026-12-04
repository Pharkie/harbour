import { Link } from "react-router-dom";

import { roleCan } from "../lib/capabilities";
import { ACCESS_LABEL_ADMIN } from "../lib/journal-access";
import { JournalCallsSection } from "./JournalCallsSection";
import { SaveButton } from "./SaveButton";
import { SettingsSubPage } from "./SectionNav";
import { JournalSidebar } from "./SectionRails";
import { PriceField, inputCls } from "./settingsFields";
import { lbl } from "./field-styles";
import type { Me, SettingsView } from "./data";
import { useSettings } from "./useSettings";

// Journal configuration as a Journal-section sub-page: the default access, the
// single global article/issue prices, and the dates the journal asks members
// for work on.
//
// 🛑 The journal EXPORT is not here: an export is not a section's
// configuration. It sits in Settings → Export data beside the other exports,
// because "can we leave?" is one question and the person asking it is a
// trustee, not an editor. Here there is only a signpost, for whoever looks in
// the obvious place first.
//
// 🛑 ONE PAGE, TWO PERMISSIONS, AND THAT IS DELIBERATE — the same shape as
// `EventSettings`: the decision follows the responsibility. When copy closes
// for an issue is the EDITOR's judgement, so "Calls for contributions" is
// `journal:write`; the default access and the two prices stay `settings:write`,
// which a `journal_admin` does not have. The page therefore draws only the
// blocks the person looking at it may change, rather than showing controls
// that 403 — and that is also why `/journal/settings` is not in
// `SECTION_SETTINGS_PATHS` in AdminApp: a gate on the whole path cannot say
// "this part, not that one".
export function JournalSettings({ me }: { me: Me }) {
  const canConfigure = roleCan(me.roles, "settings", "write");

  // Built as a list because WHICH blocks appear varies: the first one visible
  // has to be the one without a top rule, or a hidden block leaves a stray line
  // under the page title.
  // 🛑 NO DASH, AND NO COLON SENTENCE EITHER: a heading that names the thing,
  // and a plain sub-heading under it that says which part of it this is. Two
  // short lines beat one long one with punctuation doing the joining.
  const blocks: { title: string; subtitle?: string; body: React.ReactNode }[] = [
    { title: "Calls for contributions", subtitle: "New issue defaults", body: <JournalCallsSection /> },
  ];
  if (canConfigure) blocks.push({ title: "Access and prices", body: <JournalAccessAndPrices /> });

  return (
    <SettingsSubPage backTo="/journal" backLabel="Journal" title="Journal settings" rail={<JournalSidebar />}>
      {blocks.map((b, i) => (
        <section key={b.title} className={i === 0 ? "pb-7" : "border-t border-border pt-7"}>
          <h2 className={`font-serif text-ui-section font-semibold ${b.subtitle ? "mb-1" : "mb-4"}`}>{b.title}</h2>
          {/* A plain sub-heading, not a sentence: it names which part of the
              thing above this block is, and stops. */}
          {b.subtitle && <p className="kicker mb-4">{b.subtitle}</p>}
          {b.body}
        </section>
      ))}
      {canConfigure && <ExportSignpost />}
    </SettingsSubPage>
  );
}

/** The default access and the two prices — still `settings:write`, so this is its own component and is RENDERED only for a
 *  superadmin. Not merely hidden: `useSettings` fetches /api/settings on mount,
 *  which a journal admin is refused, so leaving the hook mounted would cost
 *  every one of them a 403 and an error state for a block they cannot see. */
function JournalAccessAndPrices() {
  const { settings: s, setSettings, error, saving, saved, msg, save } = useSettings();
  if (error) return <p className="text-ui text-danger">Couldn’t load settings: {error}</p>;
  if (s === null) return <p className="text-ui text-foreground-subtle">Loading…</p>;

  const setJournal = (k: keyof SettingsView["journal"], v: string) => setSettings((c) => (c ? { ...c, journal: { ...c.journal, [k]: v } } : c));
  return (
    <>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        {/* A row of its own, one column wide, so the two prices pair below it. */}
        <label className="flex flex-col gap-1.5 sm:col-span-2">
          <span className={lbl}>Default article access</span>
          <select className={`${inputCls} sm:max-w-[calc(50%-0.625rem)]`} value={s.journal.defaultAccess === "open" ? "open" : "paywall"} onChange={(e) => setJournal("defaultAccess", e.target.value)}>
            <option value="open">{ACCESS_LABEL_ADMIN.open}</option>
            <option value="paywall">{ACCESS_LABEL_ADMIN.paywall}</option>
          </select>
        </label>
        {/* 🛑 "REQUIRED" IS IN THE LABEL. Both fields carried the hint
            "Required: purchases fail if this is unset." — a note under a
            control, twice on one screen, explaining a consequence to somebody
            who already knows a price is needed to sell something. The word
            that does the work moves into the label, which is the one place
            copy-style.md keeps it. */}
        <PriceField
          label="Single-article price (£)"
          required
          pennies={s.journal.articlePricePennies}
          onChange={(cents) => setSettings((c) => (c ? { ...c, journal: { ...c.journal, articlePricePennies: cents } } : c))}
        />
        <PriceField
          label="Single-issue price (£)"
          required
          pennies={s.journal.issuePricePennies}
          onChange={(cents) => setSettings((c) => (c ? { ...c, journal: { ...c.journal, issuePricePennies: cents } } : c))}
        />
      </div>
      {/* There is no per-article or per-issue price override, and open-access
          articles are free. Not said on screen: a note about what this
          screen does NOT have is one copy-style.md cuts. */}
      <div className="mt-5 flex items-center gap-3">
        {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
        <SaveButton saving={saving} saved={saved} onClick={() => save(s)}>Save journal settings</SaveButton>
      </div>
    </>
  );
}

/** The export itself lives in Settings → Export data, beside the other
 *  exports: "can we leave?" is one question and its answers belong together.
 *  This is the signpost for somebody who looked here first, and it is
 *  rendered only for people who can follow it — a journal_admin has no
 *  settings access at all, so the link would be a dead end. */
function ExportSignpost() {
  return (
    <section className="mt-8 border-t border-border pt-6">
      <h2 className="mb-2 font-serif text-ui-section font-semibold">Taking the journal elsewhere</h2>
      <p className="mb-3 max-w-[70ch] text-ui-sm leading-relaxed text-foreground-muted">The journal export sits with the membership one, under Export data.</p>
      <Link to="/settings" className="btn btn-ghost px-3 py-1.5 text-ui-xs no-underline">
        Go to Export data
      </Link>
    </section>
  );
}

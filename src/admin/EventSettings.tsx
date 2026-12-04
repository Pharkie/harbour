import { SaveButton } from "./SaveButton";
import { SettingsSubPage } from "./SectionNav";
import { EventsSidebar } from "./SectionRails";
import { inputCls } from "./settingsFields";
import { lbl } from "./field-styles";
import {
  COMMITTEE_TICKET_SCOPES,
  COMMITTEE_TICKET_SCOPE_LABEL,
  type CommitteeTicketScope,
} from "../lib/event-comp";
import { useSettings } from "./useSettings";

// The Events section's settings, reached by the cog in the Events sidebar
// (docs/harbour-ia.md: a section's settings live inside that section).
// `settings:write`, gated on the route (SECTION_SETTINGS_PATHS in AdminApp).
export function EventSettings() {
  const { settings: s, setSettings, error, saving, saved, msg, save } = useSettings();
  return (
    <SettingsSubPage backTo="/events" backLabel="Events" title="Event settings" rail={<EventsSidebar />}>
      <section className="pb-7">
        <h2 className="mb-4 font-serif text-ui-section font-semibold">Booking</h2>
        {error ? (
          <p className="text-ui text-danger">Couldn’t load settings: {error}</p>
        ) : s === null ? (
          <p className="text-ui text-foreground-subtle">Loading…</p>
        ) : (
          <>
            {/* 🛑 A CONTROL, NOT A CONSTANT: whether the free ticket reaches the
                conference is the committee's call, so their answer is a change
                here rather than a deploy.

                🛑 AND NO NOTE UNDER IT. The label and the two options say the whole
                rule between them, and a sentence explaining that the committee gets
                one free place per event is a restatement, not a help: rationale
                belongs in a code comment, never on screen. What one place per
                event means is in docs/roles.md. */}
            <label className="flex flex-col gap-1.5">
              <span className={lbl}>Committee members’ free ticket applies to</span>
              <select
                className={`${inputCls} max-w-[22rem]`}
                value={s.events.committeeTicketScope}
                onChange={(e) =>
                  setSettings((c) => (c ? { ...c, events: { ...c.events, committeeTicketScope: e.target.value as CommitteeTicketScope } } : c))
                }
              >
                {COMMITTEE_TICKET_SCOPES.map((scope) => (
                  <option key={scope} value={scope}>
                    {COMMITTEE_TICKET_SCOPE_LABEL[scope]}
                  </option>
                ))}
              </select>
            </label>
            <div className="mt-5 flex items-center gap-3">
              {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
              <SaveButton saving={saving} saved={saved} onClick={() => save(s)}>Save booking settings</SaveButton>
            </div>
          </>
        )}
      </section>
    </SettingsSubPage>
  );
}

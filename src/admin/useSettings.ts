import { useEffect, useState } from "react";

import { useSaveFlash } from "./SaveButton";
import type { SettingsView } from "./data";

// Load + save the global settings object (GET/PATCH /api/settings), shared by the
// central Settings page and the section-owned settings sub-pages. Each page edits
// only its slice but always PATCHes the whole object back, so partial pages never
// clobber the others' values.
export function useSettings() {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { saved, flash } = useSaveFlash();

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { settings: SettingsView }) => setSettings(d.settings))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load settings"));
  }, []);

  const save = async (next: SettingsView) => {
    setSaving(true);
    setMsg(null);
    try {
      const r = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // EVERY editable slice. One missing here is typed into its screen, saved
        // without error and silently dropped before it reaches the API, and the
        // page repaints the unchanged response as though it had saved. When you
        // add a slice to SettingsView, ADD IT HERE:
        // tests/unit/settings-patch-whitelist.test.ts fails if a slice of
        // SettingsView is missing from this object.
        body: JSON.stringify({
          society: next.society,
          giftAid: next.giftAid,
          journal: next.journal,
          // The whole email slice, the From pair and `bulkSendCountdownSeconds`.
          email: next.email,
          records: next.records,
          membership: next.membership,
          events: next.events,
          ukcpRenewals: next.ukcpRenewals,
        }),
      });
      const d: { settings?: SettingsView; error?: string } = await r.json();
      if (!r.ok || !d.settings) throw new Error(d.error ?? `HTTP ${r.status}`);
      setSettings(d.settings);
      setMsg("Settings saved.");
      flash();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  return { settings, setSettings, error, saving, saved, msg, save };
}

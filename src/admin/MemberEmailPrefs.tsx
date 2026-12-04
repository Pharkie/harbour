import { useEffect, useRef, useState } from "react";

import { MEMBER_EMAIL_CATEGORIES, type EmailCategory } from "../lib/email-prefs";

// Admin view/edit of a member's marketing email preferences: the master switch
// + per-category opt-outs. Inline toggles PATCH one change at a time. A role
// that reads Emails and preferences but may not change them (the Emails admin)
// is shown the answers as text, with no toggles at all: a disabled checkbox is
// still a control (staff permissions D2). Mirrors the member's own account
// section.
type Marketing = { optIn: boolean; categories: Record<EmailCategory, boolean> };

export function MemberEmailPrefs({
  memberId,
  editable,
  onSummary,
}: {
  memberId: string;
  editable: boolean;
  /** Reports what the heading should say while this is folded away — "off", or
   *  "2 of 4". The count is the reason folding is safe: "is she getting anything
   *  from us" is answerable without opening it. */
  onSummary?: (summary: string) => void;
}) {
  const [prefs, setPrefs] = useState<Marketing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A failed load says so: `prefs` left null renders "Loading…", so a 403 or a
  // 500 would be a permanent spinner on the record.
  useEffect(() => {
    let live = true;
    fetch(`/api/members/${memberId}/email-prefs`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { prefs?: Marketing }) => {
        if (live && d.prefs) setPrefs(d.prefs);
      })
      .catch((e: unknown) => live && setError(`Couldn’t load the email preferences: ${e instanceof Error ? e.message : "no response"}`));
    return () => {
      live = false;
    };
  }, [memberId]);

  // Kept in a ref so a caller passing an inline arrow doesn't re-run this on
  // every render of the record.
  const report = useRef(onSummary);
  report.current = onSummary;
  useEffect(() => {
    if (!prefs) return;
    const on = MEMBER_EMAIL_CATEGORIES.filter((c) => prefs.categories[c.key]).length;
    report.current?.(prefs.optIn ? `${on} of ${MEMBER_EMAIL_CATEGORIES.length}` : "off");
  }, [prefs]);

  const patch = async (body: { master: boolean } | { category: EmailCategory; subscribed: boolean }) => {
    if (!editable || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/members/${memberId}/email-prefs`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = (await r.json()) as { prefs?: Marketing; error?: string };
      if (!r.ok || !d.prefs) throw new Error(d.error ?? `HTTP ${r.status}`);
      setPrefs(d.prefs);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setBusy(false);
    }
  };

  return (
      <div className="max-w-[680px]">
        {/* No standfirst and no note under the master switch: staff know their
            own job. The member-facing twin keeps its scope line, because that
            one is consent wording. */}
        {prefs === null ? (
          <div role={error ? "alert" : undefined} className={`border border-border px-4 py-3.5 text-ui-sm ${error ? "text-danger" : "text-foreground-subtle"}`}>
            {error ?? "Loading…"}
          </div>
        ) : !editable ? (
          // What they receive, as facts. A category reads "Off" while the master
          // switch is off, because that is what reaches them.
          <dl className="border border-border" data-email-prefs-readonly>
            {[{ key: "master", label: "Receives news and updates", on: prefs.optIn }, ...MEMBER_EMAIL_CATEGORIES.map((c) => ({ key: c.key, label: c.label, on: prefs.optIn && prefs.categories[c.key] }))].map((row) => (
              <div key={row.key} className="flex items-baseline justify-between gap-4 border-b border-border px-4 py-3 last:border-b-0">
                <dt className="text-ui-sm text-foreground">{row.label}</dt>
                <dd className={`text-ui-sm ${row.on ? "text-foreground" : "text-foreground-subtle"}`}>{row.on ? "On" : "Off"}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <div className="border border-border">
            <label className="flex items-start gap-2.5 border-b border-border px-4 py-3">
              <input type="checkbox" aria-label="Receives news and updates" className="mt-0.5" checked={prefs.optIn} disabled={busy} onChange={(e) => void patch({ master: e.target.checked })} />
              <span>
                <span className="text-ui-sm text-foreground">Receives news and updates</span>
              </span>
            </label>
            {MEMBER_EMAIL_CATEGORIES.map((c) => (
              <label key={c.key} className="flex items-start gap-2.5 border-b border-border px-4 py-3 last:border-b-0">
                <input
                  type="checkbox"
                  aria-label={c.label}
                  className="mt-0.5"
                  checked={prefs.categories[c.key]}
                  disabled={busy || !prefs.optIn}
                  onChange={(e) => void patch({ category: c.key, subscribed: e.target.checked })}
                />
                <span>
                  <span className="text-ui-sm text-foreground">{c.label}</span>
                  {c.description && <span className="block text-ui-xs text-foreground-subtle">{c.description}</span>}
                </span>
              </label>
            ))}
          </div>
        )}
        {/* The placeholder above already carries a load failure, so this is the
            save errors only — otherwise the same line appeared twice. */}
        {prefs !== null && error && <p className="mt-2 text-ui-xs text-danger">{error}</p>}
      </div>
  );
}

import { useCallback, useEffect, useState } from 'react';

import { api } from './apiFetch';
import { inputCls, lbl } from './field-styles';
import { useConfirm } from './useConfirm';
import {
  extensionStateLabel,
  isExtensionLive,
  missingCredentialNames,
  type ExtensionStatus,
  type HeldArchive,
} from '../lib/extensions';

// Add-ons (docs/extensions.md). Connections to outside services that can be
// switched on and off without a deploy.
//
// The page's job is to be HONEST about state. "Off", "on but the server is missing
// a key", and "on and syncing" are three different things, and the failure worth
// designing out is an integration that looks enabled while quietly doing nothing.
//
// 🛑 THE FIELDS LEAD; THE ESSAY IS BEHIND A DISCLOSURE. On a page whose whole
// job is a switch and three boxes, the explainer prose must not be the first
// and largest thing. The catalogue carries both halves (src/lib/extensions.ts):
// `summary`, one line on the page, and `detail`, behind "About this add-on".
//
// The one line STAYS on the page rather than going behind the disclosure too.
// Apply the copy-style test — delete it, and does the screen still work? For
// Zoom it does not: a reader would be left with a name, a tag, three password
// boxes and a button called "Turn Zoom on", with nothing saying that pressing it
// makes Harbour create meetings and issue per-attendee join links. That is a
// fact they cannot see and would be harmed by getting wrong, which is exactly
// the sentence docs/copy-style.md keeps.

type ExtensionView = ExtensionStatus & {
  name: string;
  summary: string;
  detail: string;
  secretFields: { key: string; label: string; hint?: string; placeholder?: string }[];
  settingsSchema: { key: string; label: string; hint?: string; placeholder?: string }[];
  docs: string;
  heldArchive?: HeldArchive | null;
};

export function Extensions() {
  const [items, setItems] = useState<ExtensionView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, Record<string, string>>>({});
  // Credential drafts are SEPARATE and always start empty. A stored credential is
  // never sent to the browser, so there is nothing to pre-fill — the field shows
  // whether one is set, and typing replaces it.
  const [secretDraft, setSecretDraft] = useState<Record<string, Record<string, string>>>({});

  const { confirm, confirmDialog } = useConfirm();

  const load = useCallback(async () => {
    try {
      const d = await api<{ extensions: ExtensionView[] }>('GET', '/api/extensions');
      setItems(d.extensions ?? []);
      setDraft(Object.fromEntries((d.extensions ?? []).map((e) => [e.key, { ...e.settings }])));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t load add-ons.');
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = async (key: string, body: Record<string, unknown>, okMsg: string) => {
    setBusy(key);
    setError(null);
    setMsg(null);
    try {
      await api('PATCH', `/api/extensions/${key}`, body);
      setMsg(okMsg);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t work.');
    } finally {
      setBusy(null);
    }
  };

  const archiveHeld = async (key: string, held: HeldArchive) => {
    const n = held.contacts.length;
    const label = `Archive ${n} ${n === 1 ? 'contact' : 'contacts'}`;
    if (await confirm({ title: `${label} in Mailchimp?`, confirmLabel: label, cancelLabel: 'Cancel' })) {
      await patch(key, { action: 'confirm-archive', at: held.at }, 'Archiving queued.');
    }
  };

  if (!loaded) return <div className="p-10 text-ui text-foreground-subtle">Loading add-ons…</div>;

  return (
    // A `<div>`: `Shell` already wraps every route in `<main id="admin-main">`,
    // so a `<main>` here is a second landmark inside the first (SectionNav.tsx).
    <div className="flex flex-1 flex-col">
      <div className="border-b border-border px-7 py-5">
        <h1 className="font-serif text-ui-page font-semibold">Add-ons</h1>
        {/* 🛑 NO STANDFIRST (§83), not even "Harbour works normally with all of
            these switched off". A sentence stays only if it states a fact the
            reader cannot see AND would be harmed by getting wrong. Nobody is
            harmed by not knowing an add-on is optional, and each row already
            states whether it is on, off, or missing a credential. */}
      </div>

      {error && <p className="px-7 pt-4 text-ui-sm text-danger">{error}</p>}
      {msg && <p className="px-7 pt-4 text-ui-sm text-foreground-muted">{msg}</p>}

      {confirmDialog}

      {items.map((e) => {
        const live = isExtensionLive(e);
        return (
          <section key={e.key} className="border-b border-border px-7 py-6">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-serif text-ui-section font-semibold">{e.name}</h2>
              <span className={`tag ${live && !e.lastError ? 'tag-good' : e.enabled ? 'tag-warn' : ''}`}>
                {extensionStateLabel(e)}
              </span>
              {e.lastSyncAt && (
                <span className="mono text-ui-xs text-foreground-subtle">
                  last sync {new Date(e.lastSyncAt).toLocaleString('en-GB')}
                </span>
              )}
            </div>
            <p className="mt-1.5 max-w-[70ch] text-ui-sm text-foreground-muted">{e.summary}</p>
            {/* `<details>`/`<summary>`, not a scripted panel: the browser makes
                it keyboard operable and announces it as a disclosure, and an
                inline handler would be dead under the production CSP anyway
                (docs/conventions.md). Same call as the FAQ block in
                page-nodes.tsx. Closed on arrival — the office opens it once,
                when they are setting the add-on up, and never again. */}
            <details className="group mt-2">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ui-xs text-primary hover:underline">
                <span aria-hidden="true" className="transition-transform group-open:rotate-90">
                  ›
                </span>
                About this add-on
              </summary>
              <p className="mt-2 max-w-[70ch] text-ui-sm leading-relaxed text-foreground-muted">{e.detail}</p>
            </details>

            {/* A missing credential is NOT the same as being switched off — and it
                is something the office CAN fix here, which is the whole point of
                the fields below. The one case it can't fix is a server with no
                encryption key, because storing an API key in plaintext is a
                downgrade nobody would see.

                🛑 WHICH KEY IS MISSING is the fact, and nothing follows it: "so
                this can't be turned on yet" would restate the tag already on the
                row, "Add them below" would describe fields the reader can see,
                and "on the server" carries the hosting point — the reader who
                can act has inputs underneath, and the reader who can't has none.
                If that is not clear enough, the fix is the control, not a
                sentence under it. */}
            {!e.configured && (
              <p className="mt-3 rounded border border-border bg-recessed px-3 py-2 text-ui-xs text-foreground-muted">
                {missingCredentialNames(e.key, e.missingEnv, e.canStoreSecrets)}{' '}
                {e.missingEnv.length > 1 ? 'are' : 'is'} not set
                {e.canStoreSecrets ? '.' : ' on the server.'}
              </p>
            )}
            {e.lastError && !(e.heldArchive && e.lastError.startsWith('Refused: would archive') && e.lastError.endsWith('Nobody was archived.')) && (
              <p className="mt-3 rounded border border-border bg-recessed px-3 py-2 text-ui-xs text-danger">
                Last sync failed: {e.lastError}
              </p>
            )}

            {e.heldArchive && (
              <div className="mt-4 max-w-[640px]">
                <h3 className="text-ui font-semibold">
                  {e.heldArchive.contacts.length} contacts waiting to be archived
                </h3>
                <ul className="m-0 mt-2 max-h-[280px] list-none overflow-y-auto rounded border border-border p-0">
                  {e.heldArchive.contacts.map((c) => (
                    <li
                      key={c.email}
                      className="flex flex-wrap justify-between gap-x-4 border-b border-border px-3 py-1.5 text-ui-sm last:border-0"
                    >
                      <span>{c.name}</span>
                      <span className="break-all text-foreground-muted">{c.email}</span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="btn btn-primary mt-3 px-3 py-1.5 text-ui-xs"
                  disabled={busy === e.key}
                  onClick={() => void archiveHeld(e.key, e.heldArchive!)}
                >
                  Archive {e.heldArchive.contacts.length} contacts
                </button>
              </div>
            )}

            {/* CREDENTIALS. Write-only: a stored value never comes back from the
                server, so the field says whether one is set and where it came
                from, and typing replaces it. Blank leaves it alone; the Clear
                button removes what was stored here and falls back to the server's
                own environment variable if there is one. */}
            {e.canStoreSecrets && e.secretFields.length > 0 && (
              <div className="mt-4 flex flex-col gap-3">
                {e.secretFields.map((f) => {
                  const source = e.secretSources[f.key];
                  return (
                    <label key={f.key} className="flex max-w-[520px] flex-col gap-1.5">
                      {/* 🛑 `lbl`, NOT `.kicker`. These name ONE control each, and
                          the test is role rather than location: a label names a
                          control, a kicker heads a group or a column
                          (src/admin/event/fields.tsx). */}
                      <span className={lbl}>
                        {f.label}
                        {source === 'admin' && <span className="ml-2 font-normal text-good">saved</span>}
                        {source === 'server' && (
                          <span className="ml-2 font-normal text-foreground-subtle">set on the server</span>
                        )}
                      </span>
                      {f.hint && (
                        <span className="text-ui-xs text-foreground-subtle">{f.hint}</span>
                      )}
                      <input
                        type="password"
                        autoComplete="off"
                        className={`${inputCls} text-ui-sm`}
                        value={secretDraft[e.key]?.[f.key] ?? ''}
                        placeholder={source ? '••••••••' : f.placeholder}
                        onChange={(ev) =>
                          setSecretDraft((d) => ({
                            ...d,
                            [e.key]: { ...(d[e.key] ?? {}), [f.key]: ev.target.value },
                          }))
                        }
                      />
                    </label>
                  );
                })}
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                    disabled={
                      busy === e.key ||
                      !Object.values(secretDraft[e.key] ?? {}).some((v) => v.trim())
                    }
                    onClick={() => {
                      const only = Object.fromEntries(
                        Object.entries(secretDraft[e.key] ?? {}).filter(([, v]) => v.trim()),
                      );
                      void patch(e.key, { secrets: only }, 'Credentials saved.').then(() =>
                        setSecretDraft((d) => ({ ...d, [e.key]: {} })),
                      );
                    }}
                  >
                    Save credentials
                  </button>
                  {Object.values(e.secretSources).includes('admin') && (
                    <button
                      type="button"
                      className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                      disabled={busy === e.key}
                      onClick={() =>
                        void patch(
                          e.key,
                          { secrets: Object.fromEntries(e.secretFields.map((f) => [f.key, ''])) },
                          'Credentials cleared.',
                        )
                      }
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="mt-4 flex flex-col gap-3">
              {e.settingsSchema.map((f) => (
                <label key={f.key} className="flex max-w-[520px] flex-col gap-1.5">
                  <span className={lbl}>{f.label}</span>
                  {/* A hint here is a PATH and nothing else: "Mailchimp → Audience
                      → Settings → Audience name and defaults" says where a value
                      lives inside another company's product, a fact the reader
                      cannot see and cannot guess. What a field is for is not a
                      hint (src/lib/extensions.ts). */}
                  {f.hint && <span className="text-ui-xs text-foreground-subtle">{f.hint}</span>}
                  <input
                    className={`${inputCls} text-ui-sm`}
                    value={draft[e.key]?.[f.key] ?? ''}
                    placeholder={f.placeholder}
                    onChange={(ev) =>
                      setDraft((d) => ({
                        ...d,
                        [e.key]: { ...(d[e.key] ?? {}), [f.key]: ev.target.value },
                      }))
                    }
                  />
                </label>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              {/* No settings fields, no Save button: "Save settings" over a form
                  that does not exist reads as a text box missing its label. */}
              {e.settingsSchema.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                  disabled={busy === e.key}
                  onClick={() =>
                    void patch(e.key, { settings: draft[e.key] ?? {} }, 'Settings saved.')
                  }
                >
                  Save settings
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary px-3 py-1.5 text-ui-xs"
                disabled={busy === e.key || (!e.enabled && !e.configured)}
                onClick={() =>
                  void patch(
                    e.key,
                    { enabled: !e.enabled },
                    e.enabled ? `${e.name} turned off.` : `${e.name} turned on.`,
                  )
                }
              >
                {e.enabled ? `Turn ${e.name} off` : `Turn ${e.name} on`}
              </button>
              {live && (
                <button
                  type="button"
                  className="btn btn-ghost px-3 py-1.5 text-ui-xs"
                  disabled={busy === e.key}
                  onClick={() => void patch(e.key, { action: 'sync' }, 'Sync queued.')}
                >
                  Sync now
                </button>
              )}
              {/* No "Credentials live on the server, not here.": it would say a
                  second time what the line above says once, and when the add-on
                  IS configured it would explain the absence of a field nobody
                  was looking for. */}
            </div>
          </section>
        );
      })}
    </div>
  );
}

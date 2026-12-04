import { useEffect, useState } from "react";

import { keyExpired } from "../../lib/api-key-grants";
import { countOf, shortDateTime } from "../../lib/format";
import { RecField } from "./parts";

type KeyRow = { id: string; name: string; prefix: string; lastUsedAt: string | null; expiresAt: string | null; paused: boolean };

/**
 * The "AI agent access" tick on a staff record (services/api-keys.ts), the keys
 * the person holds, each with a Pause button. Superadmin only: the caller
 * draws it under the Sign-in region, which only `person.signin` sees, and the
 * service refuses anybody else.
 */
export function AiAccessField({ memberId, name, initial }: { memberId: string; name: string; initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [keys, setKeys] = useState<KeyRow[]>([]);

  useEffect(() => {
    let live = true;
    void fetch(`/api/members/${memberId}/ai-access`)
      .then((r) => (r.ok ? (r.json() as Promise<{ keys: KeyRow[] }>) : { keys: [] as KeyRow[] }))
      .then((d) => {
        if (!live) return;
        setKeys(d.keys);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [memberId]);

  const toggle = async (next: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/members/${memberId}/ai-access`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: next }) });
      const d = (await r.json()) as { aiAccess?: boolean; error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setOn(Boolean(d.aiAccess));
      // Unticking ends every key the person holds.
      if (!d.aiAccess) {
        setKeys([]);
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setBusy(false);
    }
  };

  const pause = async (k: KeyRow) => {
    setMsg(null);
    try {
      const r = await fetch(`/api/api-keys/${k.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused: !k.paused }) });
      const d = (await r.json()) as { key?: KeyRow; error?: string };
      if (!r.ok || !d.key) throw new Error(d.error ?? `HTTP ${r.status}`);
      setKeys((ks) => ks.map((x) => (x.id === k.id ? { ...x, paused: d.key!.paused } : x)));
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Couldn’t save.");
    }
  };

  return (
    <RecField label="AI agent access">
      <div className="flex w-full flex-col gap-2">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
          Can give AI agents access with API keys
        </label>
        {keys.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {keys.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-2.5 text-ui-xs">
                <span className="font-medium text-foreground">{k.name}</span>
                <span className="mono text-foreground-subtle">{k.prefix}…</span>
                <span className="text-foreground-subtle">{k.lastUsedAt ? `Last used ${shortDateTime(new Date(k.lastUsedAt))}` : "Never used"}</span>
                {k.paused && <span className="tag">Paused</span>}
                {keyExpired(k.expiresAt) ? (
                  <span className="tag">Expired</span>
                ) : (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void pause(k)}>
                    {k.paused ? "Resume key" : "Pause key"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {msg && <span className="text-ui-xs text-foreground-muted">{msg}</span>}
      </div>
    </RecField>
  );
}

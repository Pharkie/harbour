import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { CopyButton } from "../admin/CopyButton";
import { Dialog } from "../admin/Dialog";
import { TypeAhead, type TypeAheadItem } from "../admin/TypeAhead";
import { useConfirm } from "../admin/useConfirm";

import { CORE_KEY_GRANTS, KEY_CAPABILITIES, KEY_CAPABILITY_GROUPS, KEY_CAPABILITY_LABELS, KEY_LEVEL_WORD, keyExpired, levelsUpTo, widens, type KeyGrants } from "../lib/api-key-grants";
import { KeyReachLine } from "./KeyReachLine";
import { API_KEY_EXPIRY_CHOICES } from "../lib/api-key-limits";
import type { AccessLevel, Capability } from "../lib/capabilities";
import { shortDate, shortDateTime } from "../lib/format";

// The member of staff's own API keys, on their account page
// (services/api-keys.ts). Talks to /api/account/api-keys, which a key itself can
// never reach. The secret is shown once, in memory, and never round-tripped.
//
// The card is the list and Create key. Making, rolling and widening a key each
// run in one dialog, in steps: what the act is, then "Confirm it's you" (a
// fresh two-factor code, its own step), then for a new secret the key, shown
// once. Pause all keys is the superadmins', on Reports → Staff access.

type KeyView = { id: string; name: string; prefix: string; createdAt: string; expiresAt: string | null; lastUsedAt: string | null; paused: boolean; grants: KeyGrants; scheduledSends: number };
type Ceilings = Partial<Record<Capability, AccessLevel>>;
type State = { aiAccess: boolean; twoFactor: boolean; keys: KeyView[]; ceilings: Ceilings };

async function send<T>(url: string, method: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(d.error ?? "Something went wrong.");
  return d;
}

const day = (iso: string): string => shortDate(new Date(iso));
const when = (iso: string): string => shortDateTime(new Date(iso));
const message = (e: unknown): string => (e instanceof Error ? e.message : "Something went wrong.");

/** The core set, less what the owner's roles don't reach. */
const coreFor = (ceilings: Ceilings): KeyGrants => Object.fromEntries(Object.entries(CORE_KEY_GRANTS).filter(([cap]) => cap in ceilings));

const hasAny = (grants: KeyGrants): boolean => Object.values(grants).some(Boolean);

/**
 * Focus follows the step. Dialog places focus when it opens; a step changes
 * inside an open dialog, and the button pressed to change it (Continue, Back)
 * is gone, so focus would fall to the page behind. It goes to the step's first
 * field, or to the last action where there is none (the way out, or Done).
 */
function useStepFocus(step: string) {
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    const surface = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    if (!surface) return;
    const field = surface.querySelector<HTMLElement>(".dialog-body input:not([disabled]), .dialog-body select:not([disabled])");
    const actions = [...surface.querySelectorAll<HTMLElement>(".dialog-actions button:not([disabled])")];
    (field ?? actions[actions.length - 1])?.focus({ preventScroll: true });
  }, [step]);
}

/** "Confirm it's you": the fresh two-factor code every key-widening act asks. */
function CodeStep({ value, onChange, onSubmit, error }: { value: string; onChange: (v: string) => void; onSubmit: () => void; error: string | null }) {
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1.5">
        <span className="field-label">Code from your authenticator app</span>
        <input
          className="field mono"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (value.trim() !== "") onSubmit();
            }
          }}
          inputMode="numeric"
          autoComplete="one-time-code"
          data-api-key-code
        />
      </label>
      {error && (
        <p role="alert" className="text-caption text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** A new secret, shown once. */
function SecretStep({ secret }: { secret: string }) {
  return (
    <div className="flex flex-col items-start gap-3" data-api-key-secret>
      <code className="mono block w-full break-all rounded border border-border p-2 text-small text-foreground">{secret}</code>
      <CopyButton value={secret} what="key" label="Copy key" />
    </div>
  );
}

function StepError({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="mt-3 text-caption text-danger">
      {error}
    </p>
  ) : null;
}

/**
 * A key's permissions, one at a time (as Cloudflare's token permissions are):
 * the ones it has, each with its level and Remove, then Add permission, a
 * search over the rest, grouped as Staff access groups them. Only what the
 * owner's roles reach is offered, and only the levels they allow.
 */
function PermissionsField({ grants, ceilings, onChange }: { grants: KeyGrants; ceilings: Ceilings; onChange: (next: KeyGrants) => void }) {
  const addId = useId();
  const given = KEY_CAPABILITIES.filter((c) => grants[c] && ceilings[c]);
  const more: TypeAheadItem[] = KEY_CAPABILITY_GROUPS.flatMap((g) =>
    g.caps.filter((c) => !grants[c] && ceilings[c]).map((cap) => ({ id: cap, label: KEY_CAPABILITY_LABELS[cap], group: g.heading })),
  );
  const set = (cap: Capability, level: AccessLevel | null) => {
    const next: Partial<Record<Capability, AccessLevel>> = { ...grants };
    if (level) next[cap] = level;
    else delete next[cap];
    onChange(next);
  };
  return (
    <fieldset className="flex flex-col gap-1.5" data-api-key-permissions>
      <legend className="field-label mb-1.5">Permissions</legend>
      {given.length === 0 ? (
        <p className="text-caption text-foreground-muted">None</p>
      ) : (
        <ul className="flex flex-col rounded border border-border">
          {given.map((cap) => (
            <li key={cap} className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 last:border-0" data-api-key-permission={cap}>
              <span className="min-w-0 flex-1 text-small text-foreground">{KEY_CAPABILITY_LABELS[cap]}</span>
              <span className="flex shrink-0 items-center gap-2">
                <select className="field w-auto text-ui-sm" aria-label={`${KEY_CAPABILITY_LABELS[cap]} level`} value={grants[cap]} onChange={(e) => set(cap, e.target.value as AccessLevel)}>
                  {levelsUpTo(ceilings[cap]!)
                    .filter((l): l is AccessLevel => l !== "none")
                    .map((l) => (
                      <option key={l} value={l}>
                        {KEY_LEVEL_WORD[l]}
                      </option>
                    ))}
                </select>
                <button type="button" className="btn btn-ghost btn-sm" aria-label={`Remove ${KEY_CAPABILITY_LABELS[cap]}`} onClick={() => set(cap, null)}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {more.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5" data-api-key-add-permission>
          <label htmlFor={addId} className="field-label">
            Add permission
          </label>
          <TypeAhead
            id={addId}
            items={more}
            onPick={(it) => set(it.id as Capability, "read")}
            placeholder=""
            ariaLabel="Add permission"
            inputClassName="field w-full"
            minChars={0}
            maxShown={more.length}
            clearOnPick
            menuClassName="max-h-[280px]"
          />
        </div>
      )}
    </fieldset>
  );
}

/** Create key: name, expiry and permissions; then the code; then the key. */
function CreateKeyDialog({ open, ceilings, onClose, onMade }: { open: boolean; ceilings: Ceilings; onClose: () => void; onMade: () => Promise<void> }) {
  const [step, setStep] = useState<"details" | "code" | "key">("details");
  const [name, setName] = useState("");
  const [days, setDays] = useState<number>(90);
  const [grants, setGrants] = useState<KeyGrants>(() => coreFor(ceilings));
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useStepFocus(step);

  // The list reloads once the key is made, with new `ceilings` each time:
  // read through a ref so a reload never sends the open dialog back a step.
  const ceilingsRef = useRef(ceilings);
  ceilingsRef.current = ceilings;
  useEffect(() => {
    if (!open) return;
    setStep("details");
    setName("");
    setDays(90);
    setGrants(coreFor(ceilingsRef.current));
    setCode("");
    setSecret(null);
    setErr(null);
  }, [open]);

  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      const made = await send<{ secret: string }>("/api/account/api-keys", "POST", { name, expiresInDays: days, code, grants });
      setSecret(made.secret);
      setStep("key");
      await onMade();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };

  const wayOut = (
    <button type="button" className="btn btn-ghost" onClick={onClose}>
      Don’t create a key
    </button>
  );

  const view: { title: string; consequence?: ReactNode; actions: ReactNode; body: ReactNode } =
    step === "details"
      ? {
          title: "Create a key",
          actions: (
            <>
              <button type="button" className="btn btn-primary" disabled={name.trim() === "" || !hasAny(grants)} onClick={() => { setErr(null); setStep("code"); }}>
                Continue
              </button>
              {wayOut}
            </>
          ),
          body: (
            <div className="flex flex-col gap-3" data-api-key-create>
              {/* A warning when a key is made. */}
              <p className="notice notice-warning text-caption">This key acts as you. Anything an AI agent does with it is recorded against you.</p>
              <label className="flex flex-col gap-1.5">
                <span className="field-label">Name</span>
                <input className="field" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Claude on my laptop" required />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="field-label">Expires after</span>
                <select className="field" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {API_KEY_EXPIRY_CHOICES.map((c) => (
                    <option key={c.days} value={c.days}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <PermissionsField grants={grants} ceilings={ceilings} onChange={setGrants} />
            </div>
          ),
        }
      : step === "code"
        ? {
            title: "Confirm it’s you",
            actions: (
              <>
                <button type="button" className="btn btn-primary" disabled={busy || code.trim() === ""} onClick={() => void create()}>
                  {busy ? "Creating…" : "Create key"}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { setErr(null); setStep("details"); }}>
                  Back
                </button>
                {wayOut}
              </>
            ),
            body: <CodeStep value={code} onChange={setCode} onSubmit={() => void create()} error={err} />,
          }
        : {
            title: "Your new key",
            consequence: "You won’t see it again.",
            actions: (
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Done
              </button>
            ),
            body: secret ? <SecretStep secret={secret} /> : null,
          };

  return (
    <Dialog open={open} onClose={onClose} title={view.title} consequence={view.consequence} size="inventory" actions={view.actions}>
      {view.body}
    </Dialog>
  );
}

/** Roll key: what rolling does; then the code; then the new key. */
function RollKeyDialog({ target, onClose, onRolled }: { target: KeyView | null; onClose: () => void; onRolled: () => Promise<void> }) {
  const [step, setStep] = useState<"confirm" | "code" | "key">("confirm");
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useStepFocus(step);
  // The name stays while the dialog shows the new key, after the list reloads.
  const [name, setName] = useState("");

  useEffect(() => {
    if (!target) return;
    setStep("confirm");
    setCode("");
    setSecret(null);
    setErr(null);
    setName(target.name);
  }, [target]);

  const roll = async () => {
    if (!target) return;
    setBusy(true);
    setErr(null);
    try {
      const made = await send<{ secret: string }>(`/api/account/api-keys/${target.id}/roll`, "POST", { code });
      setSecret(made.secret);
      setStep("key");
      await onRolled();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };

  const wayOut = (
    <button type="button" className="btn btn-ghost" onClick={onClose}>
      Keep the current key
    </button>
  );

  const view: { title: string; consequence?: ReactNode; actions: ReactNode; body: ReactNode } =
    step === "confirm"
      ? {
          title: `Roll the key “${name}”`,
          consequence: "You get a new key with the same name and settings. The current one stops working at once.",
          actions: (
            <>
              <button type="button" className="btn btn-primary" onClick={() => setStep("code")}>
                Continue
              </button>
              {wayOut}
            </>
          ),
          body: null,
        }
      : step === "code"
        ? {
            title: "Confirm it’s you",
            actions: (
              <>
                <button type="button" className="btn btn-primary" disabled={busy || code.trim() === ""} onClick={() => void roll()}>
                  {busy ? "Rolling…" : "Roll key"}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { setErr(null); setStep("confirm"); }}>
                  Back
                </button>
                {wayOut}
              </>
            ),
            body: <CodeStep value={code} onChange={setCode} onSubmit={() => void roll()} error={err} />,
          }
        : {
            title: "Your new key",
            consequence: "You won’t see it again.",
            actions: (
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Done
              </button>
            ),
            body: secret ? <SecretStep secret={secret} /> : null,
          };

  return (
    <Dialog open={target !== null} onClose={onClose} title={view.title} consequence={view.consequence} size="confirm" actions={view.actions}>
      {view.body}
    </Dialog>
  );
}

/** Change permissions: narrowing saves at once; widening asks for the code first. */
function PermissionsDialog({ target, ceilings, onClose, onSaved }: { target: KeyView | null; ceilings: Ceilings; onClose: () => void; onSaved: () => Promise<void> }) {
  const [step, setStep] = useState<"edit" | "code">("edit");
  const [grants, setGrants] = useState<KeyGrants>({});
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useStepFocus(step);

  useEffect(() => {
    if (!target) return;
    setStep("edit");
    setGrants(target.grants);
    setCode("");
    setErr(null);
  }, [target]);

  const widening = target !== null && widens(target.grants, grants);
  const save = async () => {
    if (!target) return;
    setBusy(true);
    setErr(null);
    try {
      await send(`/api/account/api-keys/${target.id}/permissions`, "PUT", { grants, code: widening ? code : undefined });
      await onSaved();
      onClose();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };

  const wayOut = (
    <button type="button" className="btn btn-ghost" onClick={onClose}>
      Keep the current permissions
    </button>
  );

  const view: { title: string; actions: ReactNode; body: ReactNode } =
    step === "edit"
      ? {
          title: `Permissions for “${target?.name ?? ""}”`,
          actions: (
            <>
              {widening ? (
                <button type="button" className="btn btn-primary" disabled={!hasAny(grants)} onClick={() => { setErr(null); setStep("code"); }}>
                  Continue
                </button>
              ) : (
                <button type="button" className="btn btn-primary" disabled={busy || !hasAny(grants)} onClick={() => void save()}>
                  {busy ? "Saving…" : "Save permissions"}
                </button>
              )}
              {wayOut}
            </>
          ),
          body: (
            <>
              <PermissionsField grants={grants} ceilings={ceilings} onChange={setGrants} />
              <StepError error={err} />
            </>
          ),
        }
      : {
          title: "Confirm it’s you",
          actions: (
            <>
              <button type="button" className="btn btn-primary" disabled={busy || code.trim() === ""} onClick={() => void save()}>
                {busy ? "Saving…" : "Save permissions"}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => { setErr(null); setStep("edit"); }}>
                Back
              </button>
              {wayOut}
            </>
          ),
          body: <CodeStep value={code} onChange={setCode} onSubmit={() => void save()} error={err} />,
        };

  // The review width: the code step's three buttons, Keep the current
  // permissions the longest, overflow the inventory width.
  return (
    <Dialog open={target !== null} onClose={onClose} title={view.title} size="review" actions={view.actions}>
      {view.body}
    </Dialog>
  );
}

export function ApiKeysSection() {
  const [state, setState] = useState<State | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<KeyView | null>(null);
  const [rolling, setRolling] = useState<KeyView | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () =>
    fetch("/api/account/api-keys")
      .then((r) => r.json() as Promise<State>)
      .then(setState)
      .catch(() => setErr("Couldn’t load your keys."));
  useEffect(() => {
    void load();
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };

  /** Delete: Harbour's destructive confirmation, the key's name typed. */
  const remove = async (k: KeyView) => {
    const ok = await confirm({
      title: `Delete the key “${k.name}”`,
      consequence: `Anything using it stops working at once.${k.scheduledSends > 0 ? ` ${k.scheduledSends === 1 ? "Its scheduled email goes" : `Its ${k.scheduledSends} scheduled emails go`} back to drafts.` : ""}`,
      typeToConfirm: k.name,
      confirmLabel: "Delete key",
      cancelLabel: "Keep the key",
    });
    if (ok) await run(async () => { await send(`/api/account/api-keys/${k.id}`, "DELETE"); await load(); });
  };

  if (!state) return err ? <p className="notice notice-danger text-caption">{err}</p> : null;

  if (!state.twoFactor) {
    return (
      <p className="text-caption text-foreground-muted">
        <a href="/account/details#two-factor">Set up two-factor authentication</a> before you create a key.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-api-keys>
      {state.keys.length === 0 ? (
        <p className="text-caption text-foreground-muted">No keys yet.</p>
      ) : (
        <ul className="flex flex-col" data-api-key-list>
          {state.keys.map((k) => (
            <li key={k.id} className="flex flex-col gap-2 border-b border-border py-3 first:pt-0 last:border-0">
              <div className="min-w-0">
                <span className="text-small font-medium text-foreground">{k.name}</span> {k.paused && <span className="tag">Paused</span>}
                <span className="block text-caption text-foreground-muted">
                  <span className="mono">{k.prefix}…</span> · {k.lastUsedAt ? `Last used ${when(k.lastUsedAt)}` : "Never used"} · {k.expiresAt ? `${keyExpired(k.expiresAt) ? "Expired" : "Expires"} ${day(k.expiresAt)}` : "Never expires"}
                </span>
                <span className="mt-0.5 block text-caption text-foreground-muted" data-api-key-reach>
                  <KeyReachLine grants={k.grants} />
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {!keyExpired(k.expiresAt) && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setEditing(k)}>
                    Change permissions
                  </button>
                )}
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setRolling(k)}>
                  Roll key
                </button>
                {!keyExpired(k.expiresAt) && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void run(async () => { await send(`/api/account/api-keys/${k.id}`, "PATCH", { paused: !k.paused }); await load(); })}>
                    {k.paused ? "Resume key" : "Pause key"}
                  </button>
                )}
                <button type="button" className="btn btn-destructive btn-sm" disabled={busy} onClick={() => void remove(k)}>
                  Delete key
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div>
        <button type="button" className="btn btn-primary btn-sm" data-api-key-new onClick={() => setCreating(true)}>
          Create key
        </button>
      </div>

      {err && <p className="notice notice-danger text-caption">{err}</p>}

      {confirmDialog}
      <CreateKeyDialog open={creating} ceilings={state.ceilings} onClose={() => setCreating(false)} onMade={load} />
      <RollKeyDialog target={rolling} onClose={() => setRolling(null)} onRolled={load} />
      <PermissionsDialog target={editing} ceilings={state.ceilings} onClose={() => setEditing(null)} onSaved={load} />
    </div>
  );
}

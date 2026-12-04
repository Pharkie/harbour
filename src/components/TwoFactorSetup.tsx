import { useEffect, useState } from "react";

import { ORG_SHORT_NAME } from "../lib/org";

// Self-service two-factor (TOTP) setup, on the account page and the staff gate.
// Talks to the JSON endpoints under /api/account/2fa. Backup codes are shown
// once, in-memory (never round-tripped through a redirect / stored in
// plaintext). Keyboard-operable.
//
// Written for somebody who has never used an authenticator: it names one app
// and where to get it, and on a phone (which cannot scan its own screen) the
// setup link opens their app directly, so nobody types a 32-character key.

type Status = { enabled: boolean; pending: boolean };
type Enrol = { secret: string; uri: string; qrSvg: string };

/**
 * Why, what and with which app, above the set-up: written
 * for somebody who has never done it. The why only for staff, whose accounts
 * reach members' records; the how is the numbered steps below it.
 */
function Intro({ staff }: { staff: boolean }) {
  return (
    <div className="flex flex-col gap-3 text-small text-foreground">
      {staff && (
        <p>Your account gives you access to members’ personal data in Harbour. Data protection law (UK GDPR) says we must keep it safe, so signing in needs two-factor authentication.</p>
      )}
      <p>Two-factor means signing in takes two things: your password, and a 6-digit code from an app on your phone or computer. Someone who learns your password still can’t get in without the code.</p>
      <p>You’ll need an authenticator app. Apple Passwords is built into iPhone and Mac. Google Authenticator and Microsoft Authenticator are free for any phone.</p>
    </div>
  );
}

async function post<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 204) return undefined as T;
  const d = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error((d as { error?: string }).error ?? "Something went wrong.");
  return d;
}

/** "Copied" for a moment after a copy, then back to the label. */
function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return [copied, copy];
}

function BackupCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [copied, copy] = useCopied();
  const text = `${ORG_SHORT_NAME} backup codes. Each works once.\n\n${codes.join("\n")}\n`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${ORG_SHORT_NAME.toLowerCase()}-backup-codes.txt`;
    a.click();
    // Revoked later: straight after the click, some browsers save an empty file.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    // Printing prints this panel alone (global.css, `data-print-isolate`).
    <div className="rounded border border-border bg-surface p-4" data-print-isolate>
      <p className="text-small font-medium text-foreground">Save your backup codes</p>
      {/* Two facts and no instruction: "shown once" is the fact that changes what
      the reader does. */}
      <p className="mt-1 text-caption text-foreground-muted">
        Each works once if you can’t get a code from your app. They won’t be shown again.
      </p>
      <ul className="mono mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-small text-foreground">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <div className="mt-4 flex flex-wrap gap-2 print:hidden">
        <button type="button" className="btn btn-secondary" onClick={() => copy(codes.join("\n"))}>{copied ? "Copied" : "Copy"}</button>
        <button type="button" className="btn btn-secondary" onClick={download}>Download</button>
        <button type="button" className="btn btn-secondary" onClick={() => window.print()}>Print</button>
      </div>
      <button type="button" className="btn btn-primary mt-4 print:hidden" onClick={onDone}>I’ve saved them</button>
    </div>
  );
}

/** `completeHref` — where to go once enrolment is finished and the backup codes
 *  have been acknowledged. Set by the staff gate screen, so somebody who was
 *  stopped on their way into Harbour lands IN Harbour rather than being left on
 *  the page that stopped them. Unset on the member account page, where enrolling
 *  is a setting rather than a door, and where "Not now" therefore has somewhere
 *  to go. */
export function TwoFactorSetup({ completeHref, staff = false }: { completeHref?: string; staff?: boolean } = {}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [enrol, setEnrol] = useState<Enrol | null>(null);
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [keyCopied, copyKey] = useCopied();

  // The pages that frame this (welcome, staff gate) head it "Set up two-factor
  // authentication"; once the codes show it is on, and they say so.
  useEffect(() => {
    if (backup && completeHref) window.dispatchEvent(new CustomEvent("two-factor:on"));
  }, [backup, completeHref]);

  const load = () => fetch("/api/account/2fa").then((r) => r.json()).then(setStatus).catch(() => setStatus({ enabled: false, pending: false }));
  useEffect(() => { void load(); }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : "Something went wrong."); } finally { setBusy(false); }
  };

  const begin = () => run(async () => { setEnrol(await post<Enrol>("/api/account/2fa/start")); setCode(""); });
  const confirm = () => run(async () => {
    const { backupCodes } = await post<{ backupCodes: string[] }>("/api/account/2fa/confirm", { code });
    setEnrol(null); setCode(""); setBackup(backupCodes); setStatus({ enabled: true, pending: false });
  });
  const disable = () => run(async () => {
    await post<void>("/api/account/2fa/disable", { code });
    setDisabling(false); setCode(""); setStatus({ enabled: false, pending: false });
  });
  const regen = () => run(async () => { setBackup((await post<{ backupCodes: string[] }>("/api/account/2fa/backup-codes")).backupCodes); });

  if (!status) return <p className="text-caption text-foreground-subtle">Loading…</p>;
  const error = err && <p className="notice notice-danger text-caption">{err}</p>;

  // Just-generated backup codes take over the panel until acknowledged.
  if (backup) return <div className="flex flex-col gap-3">{error}<BackupCodes codes={backup} onDone={() => (completeHref ? window.location.assign(completeHref) : setBackup(null))} /></div>;

  // Mid-enrolment: two numbered steps, add the account, then prove it with a code.
  if (enrol) {
    return (
      <div className="flex flex-col gap-6">
        {error}
        {completeHref && <Intro staff={staff} />}
        <section className="flex flex-col gap-3">
          <h2 className="text-small font-medium text-foreground">1. Add your account to the app</h2>
          <div className="flex flex-col items-start gap-4">
            {/* A phone cannot scan its own screen: the setup link opens the
            authenticator with the account filled in. Touch screens only, where
            an app is there to answer it. */}
            <a href={enrol.uri} className="btn btn-primary pointer-fine:hidden">Open in authenticator app</a>
            <div className="h-[148px] w-[148px] shrink-0 rounded border border-border bg-white p-1.5" role="img" aria-label="QR code to scan with your authenticator app" dangerouslySetInnerHTML={{ __html: enrol.qrSvg }} />
          </div>
          <details className="text-caption text-foreground-muted">
            <summary className="cursor-pointer">Can’t scan? Enter a key instead</summary>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <code className="mono break-all text-caption text-foreground">{enrol.secret}</code>
              <button type="button" className="btn-link text-caption" onClick={() => copyKey(enrol.secret)}>{keyCopied ? "Copied" : "Copy key"}</button>
            </div>
          </details>
        </section>
        <section className="flex flex-col gap-3">
          <h2 className="text-small font-medium text-foreground">2. Type the 6-digit code the app shows</h2>
          <label className="flex flex-col gap-1 text-caption text-foreground-subtle">
            6-digit code
            <input className="field w-40 text-center tracking-[0.25em]" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-primary" disabled={busy || code.trim().length < 6} onClick={confirm}>Turn on two-factor</button>
            {!completeHref && <button type="button" className="btn btn-ghost" onClick={() => { setEnrol(null); setErr(null); }}>Not now</button>}
          </div>
        </section>
      </div>
    );
  }

  // Enabled: regenerate codes / turn off.
  if (status.enabled) {
    return (
      <div className="flex flex-col gap-3">
        {error}
        <p className="text-small text-good">Two-factor authentication is <strong>on</strong>. You’ll enter a code from your app each time you sign in.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={regen}>Regenerate backup codes</button>
          {disabling ? (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-caption text-foreground-subtle">
                Confirm with a code
                <input className="field w-40 text-center tracking-[0.2em]" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Code to turn off two-factor" />
              </label>
              <button type="button" className="btn btn-primary" disabled={busy || !code.trim()} onClick={disable}>Turn off</button>
              <button type="button" className="btn btn-ghost" onClick={() => { setDisabling(false); setErr(null); }}>Leave it on</button>
            </div>
          ) : (
            <button type="button" className="btn btn-ghost text-primary" onClick={() => { setDisabling(true); setCode(""); setErr(null); }}>Turn off two-factor</button>
          )}
        </div>
      </div>
    );
  }

  // Disabled: why, what and which app, then the button.
  return (
    <div className="flex flex-col gap-4">
      {error}
      <Intro staff={staff} />
      <div><button type="button" className="btn btn-primary" disabled={busy} onClick={begin}>Set up two-factor</button></div>
    </div>
  );
}

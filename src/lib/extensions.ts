// The extensions (add-ons) catalogue — see docs/extensions.md.
//
// PURE and client-safe (no DB/env), so the admin bundle and the services read the
// same definitions. Adding an extension is an entry here plus its service; the
// admin page needs no changes.
//
// The bar for being an extension: Harbour must work perfectly with it switched OFF.
// Anything core doesn't belong here.

import { joinAnd } from "./format.js";

export type ExtensionSettingField = {
  key: string;
  label: string;
  /** Shown under the field: WHERE the value lives in the other company's
   *  product, and nothing else. What it is for, or what it does, is not a hint
   *  (docs/copy-style.md, "under or beside a control, NOTHING"). */
  hint?: string;
  placeholder?: string;
};

/** A credential the extension needs. Settable in Settings → Add-ons (stored
 *  encrypted) OR as an env var on the box — the resolver prefers what the office
 *  set, so a key rotated in the UI takes effect without a deploy. */
export type ExtensionSecretField = {
  /** Stable name, also the env var it falls back to. */
  key: string;
  label: string;
  /** Same rule as `ExtensionSettingField.hint`: a path, nothing else. */
  hint?: string;
  placeholder?: string;
  /** Not needed for the add-on to run, so not counted in `configured`. What
   *  needs it fails closed without it: no Mailchimp webhook secret or Zoom
   *  Secret Token, no inbound events accepted. */
  optional?: true;
};

export type ExtensionDef = {
  key: string;
  name: string;
  /** One line for the list. */
  summary: string;
  /** What it actually does, in the office's terms — shown when expanded. */
  detail: string;
  /** Credentials it needs. Named so the admin can say exactly which one is
   *  missing rather than just "not configured", and so each gets a field. */
  secretFields: ExtensionSecretField[];
  /** Non-secret settings, stored in the DB and edited in the admin. */
  settings: ExtensionSettingField[];
  /** Repo doc for whoever has to maintain it. */
  docs: string;
};

export const EXTENSIONS: ExtensionDef[] = [
  {
    key: "mailchimp",
    name: "Mailchimp",
    summary: "Sync members to Mailchimp and send campaigns from there instead of Harbour.",
    detail:
      "Harbour stays the source of truth for who exists and who has consented; Mailchimp holds a copy so the office can build and send newsletters in a tool it already knows. Shared saved views appear as Mailchimp tags. Unsubscribes made in Mailchimp are written straight back to Harbour, so someone who opts out is opted out everywhere.",
    secretFields: [
      {
        key: "MAILCHIMP_API_KEY",
        label: "API key",
        hint: "Mailchimp → Account → Extras → API keys.",
        // Deliberately not key-SHAPED. A realistic 32-hex-plus-suffix placeholder
        // trips the ggshield pre-commit scan as a real Mailchimp key, which is the
        // scan working correctly — and a placeholder does not need to be plausible
        // to be useful, only to show the -<dc> ending a real key has.
        placeholder: "your-key-here-us21",
      },
      // The `?key=` on the webhook URL Mailchimp calls. A credential like the API
      // key: anyone holding it can post forged unsubscribes and bounces.
      { key: "MAILCHIMP_WEBHOOK_SECRET", label: "Webhook secret", placeholder: "a long random string", optional: true },
    ],
    settings: [
      { key: "audienceId", label: "Audience ID", hint: "Mailchimp → Audience → Settings → Audience name and defaults.", placeholder: "a1b2c3d4e5" },
      { key: "campaignsFrom", label: "Import campaigns from", placeholder: "2026-09-01" },
    ],
    docs: "docs/extensions.md",
  },
  {
    key: "zoom",
    name: "Zoom",
    summary: "Harbour creates the Zoom meeting for an online event and gives every attendee their own join link.",
    detail:
      "For an online or hybrid event whose platform is set to Zoom, Harbour creates the meeting when the event is published, keeps its title and time in step if the event moves, and registers each person who books so they get their OWN join link rather than a shared one. Cancelling a booking revokes that person's link. With this off — or with an event set to Teams, Google Meet or somewhere else — Harbour just holds the link the office pastes in and sends that to everyone.",
    secretFields: [
      { key: "ZOOM_ACCOUNT_ID", label: "Account ID", hint: "Zoom App Marketplace → Develop → Build App → Server-to-Server OAuth → App Credentials.", placeholder: "abC1dEfGhIjKlMnOpQ" },
      { key: "ZOOM_CLIENT_ID", label: "Client ID", placeholder: "AbCdEfGhIjKlMnOpQrSt" },
      { key: "ZOOM_CLIENT_SECRET", label: "Client secret", placeholder: "a long random string" },
      // The Secret Token Zoom signs every webhook delivery with. REQUIRED: the
      // meeting.ended delivery is what queues the read of Zoom's participant
      // report, and that report decides attendance and so CPD certificates
      // (lib/event-attendance.ts `zoomRecordDecides`). Without it the webhook
      // refuses every delivery, so the add-on is not live until it is saved.
      {
        key: "ZOOM_WEBHOOK_SECRET",
        label: "Secret token",
        hint: "Zoom App Marketplace → Develop → Build App → Server-to-Server OAuth → Feature.",
        placeholder: "a long random string",
      },
    ],
    // The credentials come from a Server-to-Server OAuth app, which is the only
    // Zoom app type that can act for the account without a person signing in.
    // Nothing non-secret to configure, so no settings fields: the account the app
    // belongs to IS the account the meetings are created on.
    settings: [],
    docs: "docs/extensions.md",
  },
];

/** A stopped bulk archive, as the Add-ons screen lists it. */
export type HeldArchive = { at: string; contacts: { email: string; name: string | null }[] };

/** What a stopped run records. The Add-ons screen hides a last error that says
 *  only this, since it lists the same contacts underneath. */
export const archiveRefusal = (count: number, limit: number): string =>
  `Refused: would archive ${count} Mailchimp contacts (limit ${limit} without confirmation). Nobody was archived.`;

export const extensionDef = (key: string): ExtensionDef | undefined => EXTENSIONS.find((e) => e.key === key);

/**
 * How to NAME the credentials that are missing, for a person to read.
 *
 * There are two vocabularies and the right one depends on WHO HAS TO ACT:
 *
 *  - the office can set it here → the field's own label ("Client secret"). The
 *    input carrying that label is directly underneath, and "ZOOM_CLIENT_SECRET"
 *    is a developer's word for the same box — printing it sends a superadmin off
 *    to ask someone what it means, which is the errand this store exists to end.
 *  - it can only be set on the box → the ENV VAR NAME, unchanged. Here the
 *    actionable fact IS the variable somebody has to add, and that somebody is
 *    reading it over a shoulder or in a forwarded message.
 *
 * `missingEnv` on the wire stays env names either way — this is presentation.
 */
export function missingCredentialNames(key: string, names: string[], settableHere: boolean): string {
  if (!settableHere) return joinAnd(names);
  const def = extensionDef(key);
  return joinAnd(names.map((n) => def?.secretFields.find((f) => f.key === n)?.label ?? n));
}

/**
 * What an outside service said when asked whether the credentials it was given
 * actually work.
 *
 * `rejected` is the load-bearing part: "these are wrong" and "we couldn't ask" are
 * different answers, and only the first is evidence about the credentials. An
 * outage or a rate limit must not be able to stop an add-on being turned on.
 */
export type ExtensionCredentialCheck = { ok: true } | { ok: false; rejected: boolean; detail: string };

/** What the admin list needs to show one extension honestly. `enabled` and
 *  `configured` are DIFFERENT failures — "on but the key is missing" is a much more
 *  useful message than "not working". */
export type ExtensionStatus = {
  key: string;
  enabled: boolean;
  /** Every required credential present, from either source. */
  configured: boolean;
  /** Which required credentials are missing (names only — never values). */
  missingEnv: string[];
  /** Where each credential came from, for the admin to show. NEVER the value. */
  secretSources: Record<string, "admin" | "server">;
  /** Can credentials be stored here at all? False when the box has no encryption
   *  key, in which case the admin says so instead of offering fields that would
   *  write an API key in plaintext. */
  canStoreSecrets: boolean;
  settings: Record<string, string>;
  lastSyncAt: string | null;
  lastError: string | null;
};

/** Live = the office switched it on AND the server has what it needs. */
export const isExtensionLive = (s: Pick<ExtensionStatus, "enabled" | "configured">): boolean => s.enabled && s.configured;

/** The one-line state for the admin list.
 *
 *  🛑 "on the server" ONLY when the office can't set the credential itself:
 *  where the office can, the fields below say so by existing, and sending a
 *  superadmin to find a developer would be wrong. */
export function extensionStateLabel(s: ExtensionStatus): string {
  if (!s.enabled) return s.configured ? "Off" : "Off (not configured)";
  if (!s.configured) {
    const which = missingCredentialNames(s.key, s.missingEnv, s.canStoreSecrets);
    return `On, but ${which} ${s.missingEnv.length > 1 ? "aren't" : "isn't"} set${s.canStoreSecrets ? "" : " on the server"}`;
  }
  if (s.lastError) return "On — last sync failed";
  return s.lastSyncAt ? "On" : "On — not yet synced";
}

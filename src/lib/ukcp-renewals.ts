// THE UKCP RENEWALS SWITCH: Harbour launches without UKCP
// renewals and the committee still tests them. One setting, three values:
//
//   on       as built: every registrant renews, staff review.
//   testers  the people named in the setting see and use everything as if it
//            were on, as members and on staff screens their roles open;
//            everyone else sees off.
//   off      the renewal feature does not exist for anyone.
//
// 🛑 IT GATES THE RENEWAL FEATURE, NEVER THE REGISTRATION. A person's UKCP
// registration (registered or not, round, first registration) is membership
// data: Find a Therapist, the record's register fields and the UKCP register
// report read it whatever this says.
//
// Client-safe: the admin reads the answer off `Me.ukcpRenewals`, the server off
// services/settings.ts `canSeeUkcpRenewals`, and both come from
// `ukcpRenewalsVisible` below.

import { UUID_RE } from "./ids.js";

export const UKCP_RENEWALS_MODES = ["on", "testers", "off"] as const;
export type UkcpRenewalsMode = (typeof UKCP_RENEWALS_MODES)[number];

export const UKCP_RENEWALS_MODE_LABEL: Record<UkcpRenewalsMode, string> = {
  on: "On",
  testers: "Testers only",
  off: "Off",
};

export const DEFAULT_UKCP_RENEWALS_MODE: UkcpRenewalsMode = "on";

/** At most this many testers: a test group, not a second membership list. */
export const UKCP_RENEWALS_MAX_TESTERS = 50;

export type UkcpRenewalsSetting = { mode: UkcpRenewalsMode; testers: readonly string[] };

/** An unknown value reads as on, the column's default: a typo must not take
 *  the feature away from everyone in silence. */
export function parseUkcpRenewalsMode(v: unknown): UkcpRenewalsMode {
  return UKCP_RENEWALS_MODES.includes(v as UkcpRenewalsMode) ? (v as UkcpRenewalsMode) : DEFAULT_UKCP_RENEWALS_MODE;
}

/** The stored testers list, or the list a screen sent: member ids only, each
 *  once, capped. Anything else is dropped. */
export function cleanUkcpTesters(v: unknown): string[] {
  let list: unknown = v;
  if (typeof v === "string") {
    try {
      list = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const id of list) if (typeof id === "string" && UUID_RE.test(id)) out.add(id.toLowerCase());
  return [...out].slice(0, UKCP_RENEWALS_MAX_TESTERS);
}

/**
 * CAN THIS PERSON SEE UKCP RENEWALS? The one answer, for members and staff
 * alike: on, everyone; testers, the people named; off, nobody. A staff
 * member's roles then decide what of the feature they reach, as they always
 * have. No person (a signed-out visitor) sees it only when it is on.
 */
export function ukcpRenewalsVisible(setting: UkcpRenewalsSetting, personId: string | null | undefined): boolean {
  if (setting.mode === "on") return true;
  if (setting.mode === "off") return false;
  return !!personId && setting.testers.includes(personId.toLowerCase());
}

/** What an agent's renewal tool, a refused report or a refused route says. */
export const UKCP_RENEWALS_OFF = "UKCP renewals are switched off.";

/**
 * The addresses the renewal feature owns, answered as absent (404) to anyone
 * who cannot see it (middleware.ts). The registration's own fields are on
 * /api/members/:id like any other field, and are not here.
 *
 * The supervisor's confirmation link is answered apart (`ukcpSupervisorPath`):
 * the supervisor is not signed in, so it can only follow the switch itself.
 */
export function ukcpRenewalsPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "");
  if (p === "/account/accreditation" || p.startsWith("/account/accreditation/")) return true;
  if (p === "/api/account/accreditation" || p.startsWith("/api/account/accreditation/")) return true;
  if (p === "/api/accreditation" || p.startsWith("/api/accreditation/")) return true;
  return /^\/api\/members\/[^/]+\/(accreditation|cpd-history|renewals|supervision-confirmations)(\/|$)/.test(p);
}

/** The supervisor's confirmation page and its form post: refused only when the
 *  switch is off, since the renewal that sent the link was one somebody could
 *  see. */
export function ukcpSupervisorPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "");
  return p === "/api/confirm-supervision" || p.startsWith("/confirm-supervision/");
}

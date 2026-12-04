// What one API key may reach: a level per capability, from Harbour's own list
// (lib/capabilities.ts), never more than its owner's roles. Client-safe: the
// account page draws the list from it and the services check against it.
//
// 🛑 A KEY'S ACCESS IS THE LOWER OF ITS GRANT AND ITS OWNER'S ROLES, asked on
// every request: `grantsOf` caps the owner's row by `viaKey.grants`, so every
// `can`, `assertCan`, `assertSection` and report gate applies it with no change
// of its own. A capability the key does not name is no access. Narrowing the
// owner's roles narrows every key at once, and lowers each key's stored grants
// to match (services/api-keys.ts `trimKeysToRoles`), so giving a role back
// later widens no key: its owner widens it, with a code.

import { CAPABILITIES, CAPABILITY_LABELS, capabilityOn, type Access, type AccessLevel, type Capability, type Grant, type KeyGrants } from "./capabilities.js";

export type { KeyGrants };

/**
 * The capabilities a key can be given. Settings (refused to a key whatever its
 * grant, `assertSection`) and sign-in and staff access (a person signed in to
 * Harbour's) are not offered, so no key reaches them, nor is a capability of a
 * module that is off here (`capabilityOn`).
 */
export const KEY_CAPABILITIES: readonly Capability[] = CAPABILITIES.filter((c) => c !== "settings" && c !== "person.signin" && capabilityOn(c));

/**
 * The core set a new key starts with: enough for "export the next event's
 * attendees, name and email" (the events list and an event's attendee list,
 * Events at View) and "does this person have an active membership?" (finding
 * them, Name and email at View, and their record's membership, Membership at
 * View). Nothing else, and nothing at Edit.
 */
export const CORE_KEY_GRANTS: KeyGrants = { "person.basic": "read", "person.membership": "read", events: "read" };

/** The words the Staff access screen uses for a level (lib/access-matrix.ts),
 *  with "No access" for none. */
export const KEY_LEVEL_WORD: Record<Access, string> = { none: "No access", read: "View", edit: "Edit" };

const RANK: Record<Access, number> = { none: 0, read: 1, edit: 2 };

const levelOf = (g: Grant): Access => (typeof g === "string" ? g : g.level);

/** The highest level the owner's cell lets a key be given: a scoped cell counts
 *  at its level, since the scope stays on the key. */
export const ceilingOf = (owner: Grant): Access => levelOf(owner);

/** The levels a key can be given on a capability, lowest first, none included. */
export function levelsUpTo(ceiling: Access): Access[] {
  return (["none", "read", "edit"] as const).filter((l) => RANK[l] <= RANK[ceiling]);
}

/** A stored or sent value as grants: unknown capabilities and levels dropped,
 *  so a stray value can never grant anything. */
export function parseKeyGrants(value: unknown): KeyGrants {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<Record<Capability, AccessLevel>> = {};
  for (const cap of KEY_CAPABILITIES) {
    const v = (value as Record<string, unknown>)[cap];
    if (v === "read" || v === "edit") out[cap] = v;
  }
  return out;
}

/** True if `next` gives any capability a higher level than `prev` does. */
export function widens(prev: KeyGrants, next: KeyGrants): boolean {
  return KEY_CAPABILITIES.some((c) => RANK[next[c] ?? "none"] > RANK[prev[c] ?? "none"]);
}

/**
 * A permission's name on the account page: the committee's words
 * (`CAPABILITY_LABELS`), shortened where those carry a gloss, so the reach
 * line reads "Money: View" and the Add permission list stays a list of names.
 */
export const KEY_CAPABILITY_LABELS: Record<Capability, string> = {
  ...CAPABILITY_LABELS,
  "person.events": "A person's events",
  "people.list": "Everyone in People",
  "people.export": "Downloading lists",
  emails: "Emails",
  money: "Money",
  "reports.membership-figures": "Membership figures",
  "reports.equality": "Equality monitoring",
  "reports.events": "Events report",
  "reports.conferences": "Conference reports",
  "reports.postal-list": "Postal list",
  "reports.committee-overview": "Committee overview",
};

/** The permissions a key can be given, in Staff access's sections. */
export const KEY_CAPABILITY_GROUPS: readonly { heading: string; caps: readonly Capability[] }[] = [
  { heading: "People", caps: KEY_CAPABILITIES.filter((c) => c.startsWith("person.") || c.startsWith("people.")) },
  { heading: "Sections", caps: KEY_CAPABILITIES.filter((c) => !c.startsWith("person.") && !c.startsWith("people.") && !c.startsWith("reports.")) },
  { heading: "Reports", caps: KEY_CAPABILITIES.filter((c) => c.startsWith("reports.")) },
];

/** The key's grants in list order, for drawing: "Name and email: View". */
export function grantLines(grants: KeyGrants): { cap: Capability; label: string; level: AccessLevel; word: string }[] {
  return KEY_CAPABILITIES.flatMap((cap) => {
    const level = grants[cap];
    return level ? [{ cap, label: KEY_CAPABILITY_LABELS[cap], level, word: KEY_LEVEL_WORD[level] }] : [];
  });
}

/** What a key reaches, in one line: "Name and email: View · Events: Edit". */
export function keyReachLine(grants: KeyGrants): string {
  const lines = grantLines(grants);
  return lines.length === 0 ? "No permissions" : lines.map((l) => `${l.label}: ${l.word}`).join(" · ");
}

// ── What a keyed answer may say about a person ──────────────────────────────
//
// 🛑 A KEY READS A PERSON'S FIELDS ONLY UNDER THE PERMISSION THAT NAMES THEM,
// whatever list carries them: an Events key reads the attendee list, but the
// names and emails on it need Name and email, the access needs Private
// details, and who is a member Membership. A field the key does not cover
// comes back null. Cookie sessions are untouched: a role's own screens show
// what the role reaches.

/** The person fields a key's permission covers. */
export type PersonFieldKind = "basic" | "contact" | "private" | "membership";
const FIELD_CAP: Record<PersonFieldKind, Capability> = { basic: "person.basic", contact: "person.contact", private: "person.private", membership: "person.membership" };

type Keyed = { readonly viaKey?: { readonly grants?: KeyGrants } } | null | undefined;

/** True when `who` is a keyed request whose key does not cover `kind`. */
export function keyHides(who: Keyed, kind: PersonFieldKind): boolean {
  const key = who?.viaKey;
  return Boolean(key) && !key!.grants?.[FIELD_CAP[kind]];
}

/** `rows` with each field the key does not cover set to null. The same rows
 *  for a cookie session or a key that covers them all. */
export function forKey<T extends object>(who: Keyed, rows: T[], fields: Partial<Record<PersonFieldKind, readonly (keyof T)[]>>): T[] {
  const hidden = (Object.keys(fields) as PersonFieldKind[]).filter((k) => keyHides(who, k)).flatMap((k) => fields[k] ?? []);
  if (hidden.length === 0) return rows;
  return rows.map((r) => {
    const out = { ...r } as Record<keyof T, unknown>;
    for (const f of hidden) out[f] = null;
    return out as T;
  });
}

/** True once a key's expiry has passed: it is then rolled or deleted, never paused. */
export const keyExpired = (expiresAt: string | null, now = Date.now()): boolean => expiresAt !== null && new Date(expiresAt).getTime() <= now;

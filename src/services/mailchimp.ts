import { createHash } from "node:crypto";

import { extensionSecret } from "./extensions.js";

// Mailchimp API client — see docs/extensions.md. Deliberately thin and DB-free:
// the orchestration (who to sync, which tags) lives in services/mailchimp-sync.ts,
// mirroring how zoom.ts / event-zoom.ts are split.
//
// Dormant until MAILCHIMP_API_KEY is set AND the extension is switched on. Nothing
// here throws at callers; a Mailchimp outage must never break a Harbour flow.

// THE KEY COMES FROM THE SERVICE, not from env at module load, so a key saved
// in Settings → Add-ons takes effect without a hosting change. The resolver
// prefers what the office saved (encrypted) and falls back to the env var of
// the same name, so a fresh install still bootstraps from the environment.
const apiKey = (): Promise<string | null> => extensionSecret("mailchimp", "MAILCHIMP_API_KEY");

/** Mailchimp keys end in "-<dc>" (e.g. "…-us21") and THAT is the API host — get it
 *  wrong and every call 404s against a datacentre that isn't yours. */
function datacentreOf(key: string | null): string | null {
  const dc = key?.split("-")[1];
  return dc && /^[a-z]{2}\d+$/.test(dc) ? dc : null;
}

/** True once a well-formed key is present. The extension's on/off switch is
 *  checked separately (services/extensions.ts) — both must hold. */
export const isMailchimpConfigured = async (): Promise<boolean> => datacentreOf(await apiKey()) !== null;

export type McFail = { ok: false; reason: "not_configured" | "not_found" | "error"; detail?: string; permanent?: boolean };
export type McResult<T = unknown> = ({ ok: true } & T) | McFail;
export type McOk = { ok: true } | McFail;

/** Mailchimp answers its signup throttles with a 400, told apart only by the
 *  words in the body. */
const SIGNUP_THROTTLE = /signed up to a lot of lists|too many (recent )?signup/i;

/** A refusal of this request that trying again will not change. A bad key, a
 *  timeout, a rate limit or a signup throttle is not one. */
const permanentRefusal = (status: number, detail: string): boolean =>
  status >= 400 && status < 500 && ![401, 403, 404, 408, 429].includes(status) && !SIGNUP_THROTTLE.test(detail);

/** The subscriber hash Mailchimp keys members on: MD5 of the lower-cased email.
 *  Deterministic, which is what makes every upsert idempotent. */
export const subscriberHash = (email: string): string => createHash("md5").update(email.trim().toLowerCase()).digest("hex");

type ApiOutcome<T> = { ok: true; data: T } | { ok: false; status: number; detail: string };

async function api<T>(path: string, init: RequestInit = {}): Promise<ApiOutcome<T>> {
  const key = await apiKey();
  const dc = datacentreOf(key);
  if (!key || !dc) return { ok: false, status: 0, detail: "Mailchimp is not configured" };
  try {
    const res = await fetch(`https://${dc}.api.mailchimp.com/3.0${path}`, {
      ...init,
      headers: {
        // Mailchimp accepts HTTP Basic with any username and the key as password.
        Authorization: `Basic ${Buffer.from(`harbour:${key}`).toString("base64")}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, detail: text.slice(0, 500) };
    return { ok: true, data: (text ? JSON.parse(text) : {}) as T };
  } catch (e) {
    return { ok: false, status: 0, detail: e instanceof Error ? e.message : "mailchimp request failed" };
  }
}

/** Check the key works and the audience exists — the "Test connection" action. */
export async function verifyAudience(audienceId: string): Promise<McResult<{ name: string; memberCount: number }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<{ name?: string; stats?: { member_count?: number } }>(`/lists/${encodeURIComponent(audienceId)}`);
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true, name: res.data.name ?? "(unnamed audience)", memberCount: res.data.stats?.member_count ?? 0 };
}

export type McMemberInput = {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  /** Extra merge fields for segmenting in Mailchimp's own UI (tier, status…). */
  merge?: Record<string, string>;
};

/**
 * Create-or-update one contact, or PATCH an existing contact only when updateOnly is set.
 *
 * ⚠️ Uses `status_if_new`, NEVER `status`. Sending `status: "subscribed"` on a sync
 * silently RE-SUBSCRIBES anyone who unsubscribed inside Mailchimp — a
 * data-protection incident that looks like a working sync. `status_if_new` only
 * applies when the contact is created and never touches an existing one, so
 * Mailchimp's own opt-outs survive every sync. Harbour-side opt-outs are handled by
 * archiving (see `archiveMember`), not by pushing a status.
 *
 * `status` is what Mailchimp says the contact is now, and `ok` alone does not
 * mean they are on the list: both calls answer 200 for an archived contact and
 * leave it archived. Only "subscribed" is on the list.
 */
export async function upsertMember(audienceId: string, m: McMemberInput, updateOnly = false): Promise<McOk & { status?: string }> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const merge_fields: Record<string, string> = {
    ...(m.firstName ? { FNAME: m.firstName.slice(0, 100) } : {}),
    ...(m.lastName ? { LNAME: m.lastName.slice(0, 100) } : {}),
    ...(m.merge ?? {}),
  };
  const res = await api<{ status?: string }>(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(m.email)}`, {
    method: updateOnly ? "PATCH" : "PUT",
    body: JSON.stringify({
      email_address: m.email.trim().toLowerCase(),
      ...(updateOnly ? {} : { status_if_new: "subscribed" }),
      ...(Object.keys(merge_fields).length ? { merge_fields } : {}),
    }),
  });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail, permanent: permanentRefusal(res.status, res.detail) };
  return { ok: true, status: res.data.status };
}

/**
 * Bring an archived contact back, keeping its tags and merge fields. The one
 * call that sends `status`, so it overrides whatever the contact was: who may
 * ask for it is `mayReviveArchivedContact` (services/mailchimp-sync.ts).
 */
export async function reviveMember(audienceId: string, email: string): Promise<McOk & { status?: string }> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<{ status?: string }>(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}`, {
    method: "PUT",
    body: JSON.stringify({ email_address: email.trim().toLowerCase(), status: "subscribed" }),
  });
  // A contact Mailchimp will not take back (compliance state above all) stays
  // archived: trying again changes nothing. A bad key or a rate limit is a failure.
  if (!res.ok && (permanentRefusal(res.status, res.detail) || res.status === 404)) return { ok: true, status: "archived" };
  if (!res.ok) return { ok: false, reason: "error", detail: res.detail };
  return { ok: true, status: res.data.status };
}

/**
 * Set which of OUR tags a contact has. Harbour saved views are the source of truth, so
 * tags we manage are added/removed to match, but tags the office created by hand in
 * Mailchimp are left alone (we only ever send the ones we own).
 */
export async function setMemberTags(audienceId: string, email: string, tags: { name: string; active: boolean }[]): Promise<McOk> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  if (!tags.length) return { ok: true };
  const res = await api(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}/tags`, {
    method: "POST",
    body: JSON.stringify({ tags: tags.map((t) => ({ name: t.name.slice(0, 100), status: t.active ? "active" : "inactive" })) }),
  });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true };
}

/**
 * Archive someone who no longer has consent in Harbour.
 *
 * ARCHIVE, not delete: deletion is permanent in Mailchimp and destroys their
 * unsubscribe history, so the same address could later be re-added as a fresh
 * subscriber — losing the very record we're trying to honour. Archiving stops the
 * mail and keeps the history.
 */
export async function archiveMember(audienceId: string, email: string): Promise<McOk & { missing?: boolean }> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}`, { method: "DELETE" });
  // Already gone / never there is success — archiving is meant to be idempotent.
  // `missing` is for a caller that must tell that from a wrong audience id.
  if (res.ok || res.status === 404) return res.ok ? { ok: true } : { ok: true, missing: true };
  // A 405 may mean it is archived already, so ask.
  if (res.status === 405) {
    const contact = await api<{ status?: string }>(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}?fields=status`);
    if (contact.ok && contact.data.status === "archived") return { ok: true };
  }
  return { ok: false, reason: "error", detail: res.detail };
}

/** A contact's status in the audience, or null when it holds no such contact,
 *  and when Mailchimp says it last changed. */
export async function contactStatus(audienceId: string, email: string): Promise<McResult<{ status: string | null; lastChanged?: string }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<{ status?: string; last_changed?: string }>(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}?fields=status,last_changed`);
  if (res.ok) return { ok: true, status: res.data.status ?? "unknown", lastChanged: res.data.last_changed };
  return res.status === 404 ? { ok: true, status: null } : { ok: false, reason: "error", detail: res.detail };
}

/**
 * Permanently delete a contact (Mailchimp's delete-permanent action), for
 * erasure: archiving keeps name, email and activity for good. Already gone
 * (404) is success.
 */
export async function deleteMemberPermanently(audienceId: string, email: string): Promise<McOk> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api(`/lists/${encodeURIComponent(audienceId)}/members/${subscriberHash(email)}/actions/delete-permanent`, { method: "POST" });
  if (!res.ok && res.status !== 404) return { ok: false, reason: "error", detail: res.detail };
  return { ok: true };
}

// ── Campaigns (read-only) ────────────────────────────────────────────────────
// Campaigns are authored and sent ENTIRELY in Mailchimp: the Harbour composer
// is only for Harbour's own sends. So Harbour never creates a campaign here; it
// DISCOVERS sent ones and pulls the record back, which is what keeps a member's
// timeline complete.

export type McCampaign = { id: string; title: string | null; subject: string | null; sentAt: string | null };

/** Campaigns Mailchimp has actually SENT, newest first. `since` narrows to
 *  campaigns sent after it (the import passes the cut-over date). */
export async function listSentCampaigns(since?: Date, limit = 50): Promise<McResult<{ campaigns: McCampaign[] }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const params = new URLSearchParams({ status: "sent", sort_field: "send_time", sort_dir: "DESC", count: String(Math.min(limit, 1000)) });
  if (since) params.set("since_send_time", since.toISOString());
  type C = { id?: string; settings?: { title?: string; subject_line?: string }; send_time?: string };
  const res = await api<{ campaigns?: C[] }>(`/campaigns?${params.toString()}`);
  if (!res.ok) return { ok: false, reason: "error", detail: res.detail };
  const campaigns = (res.data.campaigns ?? [])
    .filter((c) => c.id)
    .map((c) => ({
      id: c.id!,
      title: c.settings?.title ?? null,
      subject: c.settings?.subject_line ?? null,
      sentAt: c.send_time ?? null,
    }));
  return { ok: true, campaigns };
}

/**
 * WHO a campaign was sent to. This is the endpoint that matters for the timeline —
 * "what have we sent this person" — rather than the open/click detail.
 * Paged, because a report can exceed one response.
 */
export async function campaignRecipients(campaignId: string): Promise<McResult<{ emails: string[] }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const emails: string[] = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 20_000; offset += pageSize) {
    type S = { email_address?: string };
    const res = await api<{ sent_to?: S[]; total_items?: number }>(`/reports/${encodeURIComponent(campaignId)}/sent-to?count=${pageSize}&offset=${offset}`);
    if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
    const page = (res.data.sent_to ?? []).map((s) => (s.email_address ?? "").toLowerCase()).filter(Boolean);
    emails.push(...page);
    if (page.length < pageSize) break; // last page
  }
  return { ok: true, emails };
}

/**
 * Every email currently in an audience (paged). Used by the dry-run preview to
 * diff against Harbour LOCALLY — one page per 1000 contacts, rather than a
 * per-person existence check that would be ~700 API calls and hit rate limits.
 *
 * `fields` keeps the payload to just the addresses; on a 1,400-contact audience the
 * full member objects would be megabytes.
 */
export async function listAudienceEmails(audienceId: string, only?: "archived"): Promise<McResult<{ contacts: { email: string; status: string; lastChanged?: string }[]; total: number }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  const contacts: { email: string; status: string; lastChanged?: string }[] = [];
  let total = 0;
  const pageSize = 1000;
  for (let offset = 0; offset < 50_000; offset += pageSize) {
    type M = { email_address?: string; status?: string; last_changed?: string };
    const res = await api<{ members?: M[]; total_items?: number }>(
      `/lists/${encodeURIComponent(audienceId)}/members?fields=members.email_address,members.status,members.last_changed,total_items&count=${pageSize}&offset=${offset}${only ? `&status=${only}` : ""}`,
    );
    if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
    if (!Array.isArray(res.data?.members) || !validCount(res.data.total_items) || (offset > 0 && res.data.total_items !== total)) {
      return { ok: false, reason: "error", detail: "the audience contact list was incomplete" };
    }
    total = res.data.total_items;
    const page = res.data.members
      .map((m) => ({ email: typeof m?.email_address === "string" ? m.email_address.trim().toLowerCase() : "", status: m?.status ?? "unknown", lastChanged: m?.last_changed }))
      .filter((c) => c.email);
    contacts.push(...page);
    if (page.length < pageSize) break;
  }
  if (contacts.length !== total || new Set(contacts.map((c) => c.email)).size !== total) {
    return { ok: false, reason: "error", detail: "the audience contact list was incomplete" };
  }
  return { ok: true, contacts, total };
}

/** Subscribed / unsubscribed / cleaned counts. Mailchimp bills on subscribed +
 *  unsubscribed; CLEANED contacts are not billed, which is why the raw member list
 *  total overstates the billable figure. */
export async function audienceStats(audienceId: string): Promise<McResult<{ name: string; subscribed: number; unsubscribed: number; cleaned: number; billable: number }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  type S = { name?: string; stats?: { member_count?: number; unsubscribe_count?: number; cleaned_count?: number } };
  const res = await api<S>(`/lists/${encodeURIComponent(audienceId)}?fields=name,stats`);
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  const subscribed = res.data.stats?.member_count ?? 0;
  const unsubscribed = res.data.stats?.unsubscribe_count ?? 0;
  const cleaned = res.data.stats?.cleaned_count ?? 0;
  return { ok: true, name: res.data.name ?? "(unnamed)", subscribed, unsubscribed, cleaned, billable: subscribed + unsubscribed };
}

/** The Essentials plan's contact ceiling. */
export const MAILCHIMP_PLAN_LIMIT = 1500;

const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type ListStats = { stats?: { member_count?: number; unsubscribe_count?: number } };

/** Billable contacts across a set of audiences: subscribed + unsubscribed of
 *  each. Mailchimp bills the whole account, not one audience. */
export const billableAcrossAudiences = (lists: ListStats[]): number =>
  lists.reduce((n, l) => n + (l.stats?.member_count ?? 0) + (l.stats?.unsubscribe_count ?? 0), 0);

/** Room left on the plan after a sync: limit - account-wide billable - adds + archives. */
export const planHeadroom = (accountBillable: number, wouldAdd: number, wouldArchive: number, limit = MAILCHIMP_PLAN_LIMIT): number =>
  limit - (accountBillable + wouldAdd - wouldArchive);

/** Billable contacts across EVERY audience in the account. Fails closed: if the
 *  audience list is not wholly read, we refuse rather than undercount. */
export async function accountBillableContacts(): Promise<McResult<{ billable: number; audiences: number }>> {
  if (!(await isMailchimpConfigured())) return { ok: false, reason: "not_configured" };
  type L = { lists?: ListStats[]; total_items?: number };
  const res = await api<L>(`/lists?fields=lists.stats,total_items&count=1000`);
  if (!res.ok) return { ok: false, reason: "error", detail: res.detail };
  const lists = res.data?.lists;
  if (!Array.isArray(lists) || !validCount(res.data.total_items) || lists.length !== res.data.total_items || lists.some((list) => !validCount(list?.stats?.member_count) || !validCount(list?.stats?.unsubscribe_count))) {
    return { ok: false, reason: "error", detail: "the account's audience list was incomplete" };
  }
  const billable = billableAcrossAudiences(lists);
  if (!validCount(billable)) return { ok: false, reason: "error", detail: "the account contact count was invalid" };
  return { ok: true, billable, audiences: lists.length };
}

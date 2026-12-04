import type { ExtensionCredentialCheck } from "../lib/extensions.js";
import { extensionSecrets } from "./extensions.js";

// Zoom integration (design + PoC results: docs/zoom-integration.md). Gives each
// booker their OWN join link for an online event, instead of one shared link, so
// links can't be quietly passed around and real attendance comes back to drive CPD
// certificates.
//
// Server-to-Server OAuth (account-level, no user interaction). DORMANT until the
// three creds are set — exactly like SES/Stripe: every call returns
// { ok:false, reason:"not_configured" } and callers keep their current behaviour
// (a shared joinUrl, or none). Nothing here throws at the caller; a Zoom hiccup
// must never fail a booking.
//
// Uses meeting REGISTRATION, which is included on the paid Meetings plan — no
// Webinars add-on. Registration is what makes Zoom mint a per-registrant join URL.

// CREDENTIALS COME FROM THE SERVICE, not from env at module load, or anything
// the office set in Settings → Add-ons would be invisible. The resolver prefers
// what the office saved (encrypted, services/secret-box.ts) and falls back to
// the env var of the same name, so a fresh install still bootstraps from the
// environment and a rotated key takes effect without a deploy.
//
// Async because it reads a row.
async function creds(): Promise<{ accountId: string; clientId: string; clientSecret: string } | null> {
  // One read for all three, not three.
  const s = await extensionSecrets("zoom");
  const [accountId, clientId, clientSecret] = [s["ZOOM_ACCOUNT_ID"], s["ZOOM_CLIENT_ID"], s["ZOOM_CLIENT_SECRET"]];
  return accountId && clientId && clientSecret ? { accountId, clientId, clientSecret } : null;
}

/** True once the Server-to-Server OAuth creds are present, from either source.
 *  Gate every call on this. */
export const isZoomConfigured = async (): Promise<boolean> => (await creds()) !== null;

export type ZoomFail = { ok: false; reason: "not_configured" | "host_cannot_register" | "not_found" | "error"; detail?: string };
export type ZoomResult<T = unknown> = ({ ok: true } & T) | ZoomFail;
/** For calls that either work or don't — no payload to return. */
export type ZoomOk = { ok: true } | ZoomFail;

/**
 * How long any one Zoom call may take. A seat is booked with Zoom's answer
 * awaited (event-zoom.ts `registerTicketHolder`), so a Zoom that accepts the
 * connection and never replies would otherwise hold the member's booking, and a
 * paid place's hand-off to Stripe, for as long as the socket lives. Timing out
 * is the same failure as Zoom being down, which every caller already handles.
 */
const ZOOM_TIMEOUT_MS = 8000;

// ── Auth ─────────────────────────────────────────────────────────────────────
// S2S tokens last an hour; cache and refresh a minute early rather than minting
// one per call (registrant adds happen per booking).
let token: { value: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string | null> {
  if (token && token.expiresAt > Date.now()) return token.value;
  const c = await creds();
  if (!c) return null;
  const basic = Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64");
  try {
    const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(c.accountId)}`, {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(ZOOM_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!res.ok || !body.access_token) return null;
    token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - 60_000 };
    return token.value;
  } catch {
    return null;
  }
}

/**
 * Forget the cached access token, because the credentials behind it changed.
 *
 * Without this a key rotated in Settings → Add-ons does nothing for up to an hour
 * — the token minted from the OLD app stays valid and cached, so the save appears
 * to work and Harbour carries on as before. Worse when the new credentials belong
 * to a different Zoom account: meetings would keep being created on the old one.
 */
export function resetZoomToken(): void {
  token = null;
}

/**
 * Ask Zoom, now, whether the stored credentials actually work — by minting a
 * token, which is the cheapest call that proves all three at once.
 *
 * This exists so wrong credentials fail in the Add-ons screen, seconds after
 * they're pasted, rather than weeks later when publishing an event quietly
 * doesn't create a meeting.
 *
 * 🛑 Only a 400/401 counts as REJECTED. Bad credentials return `400
 * {"reason":"Invalid client_id or client_secret","error":"invalid_client"}`
 * (verified against the live endpoint). A timeout, a 429 or a 5xx says
 * nothing about the credentials and must not block the office turning Zoom on.
 */
export async function verifyZoomCredentials(): Promise<ExtensionCredentialCheck> {
  const c = await creds();
  if (!c) return { ok: false, rejected: true, detail: "Zoom's credentials aren't set." };
  const basic = Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64");
  try {
    const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(c.accountId)}`, {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(ZOOM_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; reason?: string };
    if (res.ok && body.access_token) {
      // Keep what we just paid for rather than minting a second one a moment later.
      token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - 60_000 };
      return { ok: true };
    }
    if (res.status === 400 || res.status === 401) {
      // Zoom's own words. It knows which of the three is wrong and we don't.
      return { ok: false, rejected: true, detail: `Zoom rejected these credentials: ${body.reason ?? `HTTP ${res.status}`}.` };
    }
    return { ok: false, rejected: false, detail: `Zoom didn't answer (HTTP ${res.status}).` };
  } catch {
    return { ok: false, rejected: false, detail: "Zoom couldn't be reached." };
  }
}

type ApiOutcome<T> = { ok: true; data: T } | { ok: false; status: number; code?: number; detail: string };

/** One Zoom API call. Never throws — the caller decides what a failure means. */
async function api<T>(path: string, init: RequestInit = {}): Promise<ApiOutcome<T>> {
  const bearer = await accessToken();
  if (!bearer) return { ok: false, status: 0, detail: "could not obtain a Zoom access token" };
  try {
    const res = await fetch(`https://api.zoom.us/v2${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(ZOOM_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      // Zoom puts a numeric `code` in the body — the useful discriminator (3027 =
      // host can't register, 3001/1001 = not found, 3002 = meeting in progress).
      let code: number | undefined;
      try {
        code = (JSON.parse(text) as { code?: number }).code;
      } catch {
        /* non-JSON error body */
      }
      return { ok: false, status: res.status, code, detail: text.slice(0, 500) };
    }
    return { ok: true, data: (text ? JSON.parse(text) : {}) as T };
  } catch (e) {
    return { ok: false, status: 0, detail: e instanceof Error ? e.message : "zoom request failed" };
  }
}

// ── Meetings ─────────────────────────────────────────────────────────────────

export type ZoomMeeting = { meetingId: string; meetingUuid: string; joinUrl: string; registrationUrl: string | null };
type MeetingResponse = { id: number; uuid: string; join_url: string; registration_url?: string; settings?: Record<string, unknown> };

/**
 * Create a registration-enabled meeting for an online event.
 *
 *  - `approval_type: 0` (auto-approve) is what turns registration ON, which is
 *    what makes Zoom mint a unique join_url per registrant.
 *  - `allow_multiple_devices: false` is the anti-sharing setting: a given link can
 *    only be in use on one device at a time (verified in the PoC).
 *  - We suppress Zoom's own registrant email — Harbour sends the branded one.
 */
export async function createEventMeeting(opts: { topic: string; startsAt: Date; durationMinutes: number; agenda?: string }): Promise<ZoomResult<{ meeting: ZoomMeeting }>> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<MeetingResponse>("/users/me/meetings", {
    method: "POST",
    body: JSON.stringify({
      topic: opts.topic.slice(0, 200),
      type: 2, // scheduled — registration requires a scheduled meeting
      start_time: opts.startsAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
      duration: Math.max(15, Math.min(opts.durationMinutes, 1440)),
      timezone: "Europe/London",
      ...(opts.agenda ? { agenda: opts.agenda.slice(0, 2000) } : {}),
      settings: {
        approval_type: 0,
        registration_type: 1,
        allow_multiple_devices: false,
        waiting_room: false,
        join_before_host: true,
        registrants_email_notification: false,
      },
    }),
  });
  if (!res.ok) return { ok: false, reason: "error", detail: res.detail };
  return { ok: true, meeting: toMeeting(res.data) };
}

const toMeeting = (m: MeetingResponse): ZoomMeeting => ({
  meetingId: String(m.id),
  meetingUuid: m.uuid,
  joinUrl: m.join_url,
  registrationUrl: m.registration_url ?? null,
});

/** One meeting as Zoom holds it (its joining link, for a meeting made before
 *  Harbour kept it). */
export async function getEventMeeting(meetingId: string): Promise<ZoomResult<{ meeting: ZoomMeeting }>> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<MeetingResponse>(`/meetings/${meetingId}`, { method: "GET" });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true, meeting: toMeeting(res.data) };
}

/** Push a changed date/duration/title to an existing meeting. */
export async function updateEventMeeting(meetingId: string, patch: { topic?: string; startsAt?: Date; durationMinutes?: number }): Promise<ZoomOk> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api(`/meetings/${meetingId}`, {
    method: "PATCH",
    body: JSON.stringify({
      ...(patch.topic ? { topic: patch.topic.slice(0, 200) } : {}),
      ...(patch.startsAt ? { start_time: patch.startsAt.toISOString().replace(/\.\d{3}Z$/, "Z") } : {}),
      ...(patch.durationMinutes ? { duration: Math.max(15, Math.min(patch.durationMinutes, 1440)) } : {}),
    }),
  });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true };
}

/** End a live meeting. Needed before delete: Zoom refuses to delete an in-progress
 *  meeting (code 3002), which is exactly what a cancel-during-the-event hits. */
export async function endMeeting(meetingId: string): Promise<ZoomOk> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api(`/meetings/${meetingId}/status`, { method: "PUT", body: JSON.stringify({ action: "end" }) });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true };
}

/**
 * Delete a meeting (the event was cancelled), so nobody is left holding a working
 * link to something nobody will host. Ends it first if it's mid-flight.
 *
 * SAFETY: callers must only ever pass a meeting id Harbour itself stored on an
 * event — never one discovered by listing the account.
 */
export async function deleteEventMeeting(meetingId: string): Promise<ZoomOk> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  let res = await api(`/meetings/${meetingId}`, { method: "DELETE" });
  if (!res.ok && res.code === 3002) {
    await endMeeting(meetingId);
    res = await api(`/meetings/${meetingId}`, { method: "DELETE" });
  }
  // Already gone is success — deletion is meant to be idempotent.
  if (!res.ok && res.status !== 404) return { ok: false, reason: "error", detail: res.detail };
  return { ok: true };
}

// ── Registrants (the per-person links) ───────────────────────────────────────

export type ZoomRegistrant = { registrantId: string; joinUrl: string };

/**
 * Register one booker and get their unique join link.
 *
 * `host_cannot_register` is a real case, not a freak error: Zoom refuses (code
 * 3027) when the address is the meeting's host — e.g. a staff member who hosts the
 * event and also books a ticket. The caller falls back to the plain meeting link
 * rather than showing them an error.
 */
export async function addRegistrant(meetingId: string, person: { email: string; firstName: string; lastName?: string }): Promise<ZoomResult<{ registrant: ZoomRegistrant }>> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api<{ registrant_id?: string; id?: string | number; join_url: string }>(`/meetings/${meetingId}/registrants`, {
    method: "POST",
    body: JSON.stringify({
      email: person.email,
      first_name: person.firstName.slice(0, 64) || "Attendee",
      ...(person.lastName ? { last_name: person.lastName.slice(0, 64) } : {}),
    }),
  });
  if (!res.ok) {
    if (res.code === 3027) return { ok: false, reason: "host_cannot_register" };
    return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  }
  const id = res.data.registrant_id ?? (res.data.id != null ? String(res.data.id) : "");
  return { ok: true, registrant: { registrantId: id, joinUrl: res.data.join_url } };
}

/** Revoke one person's link (ticket cancelled/refunded). Zoom keeps the record as
 *  cancelled, which is why there's no "delete registrant" — the audit trail stays. */
export async function cancelRegistrant(meetingId: string, email: string): Promise<ZoomOk> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const res = await api(`/meetings/${meetingId}/registrants/status`, {
    method: "PUT",
    body: JSON.stringify({ action: "cancel", registrants: [{ email }] }),
  });
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
  return { ok: true };
}

// ── Attendance ───────────────────────────────────────────────────────────────

export type ZoomParticipant = { registrantId: string | null; email: string | null; name: string; joinedAt: Date; leftAt: Date | null; minutes: number };

/**
 * Who actually joined. Past-meeting reports key on the meeting UUID for a specific
 * occurrence; a numeric id resolves to the most recent one. A UUID containing "/"
 * or starting with "+" must be DOUBLE url-encoded — a well-known Zoom trap that
 * silently 404s otherwise.
 *
 * Note the report can lag a few minutes after a meeting ends, so the caller should
 * retry rather than treat an empty list as "nobody came".
 */
export async function meetingParticipants(meetingIdOrUuid: string): Promise<ZoomResult<{ participants: ZoomParticipant[] }>> {
  if (!(await isZoomConfigured())) return { ok: false, reason: "not_configured" };
  const key = meetingIdOrUuid.includes("/") || meetingIdOrUuid.startsWith("+") ? encodeURIComponent(encodeURIComponent(meetingIdOrUuid)) : encodeURIComponent(meetingIdOrUuid);
  type P = { registrant_id?: string; user_email?: string; name?: string; join_time?: string; leave_time?: string; duration?: number };
  // `registrant_id` only comes back when asked for. Follow next_page_token to the
  // end: a report is paged, and someone past page one would count as absent.
  const raw: P[] = [];
  let token = "";
  for (let page = 0; page < 50; page += 1) {
    const res = await api<{ participants?: P[]; next_page_token?: string }>(
      `/report/meetings/${key}/participants?page_size=300&include_fields=registrant_id${token ? `&next_page_token=${encodeURIComponent(token)}` : ""}`,
    );
    if (!res.ok) return { ok: false, reason: res.status === 404 ? "not_found" : "error", detail: res.detail };
    raw.push(...(res.data.participants ?? []));
    token = res.data.next_page_token ?? "";
    if (!token) break;
  }
  const participants = raw.map((p) => ({
    registrantId: p.registrant_id || null,
    email: p.user_email ? p.user_email.toLowerCase() : null,
    name: p.name ?? "",
    joinedAt: new Date(p.join_time ?? Date.now()),
    leftAt: p.leave_time ? new Date(p.leave_time) : null,
    minutes: Math.round((p.duration ?? 0) / 60),
  }));
  return { ok: true, participants };
}

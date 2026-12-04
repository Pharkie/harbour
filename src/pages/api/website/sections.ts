import type { APIRoute } from "astro";

import { APP_SECTION_KEYS, type AppSectionKey } from "../../../lib/site-sections.js";
import { assertSection, jsonRoute } from "../../../services/authz.js";
import { isSiteMode } from "../../../lib/site-offline.js";
import { offlineSections, setSiteMode, setSiteOffline, siteMode } from "../../../services/settings.js";
import { setSectionsOffline } from "../../../services/site-pages.js";

// Which parts of the public site are serving. See src/lib/site-sections.ts for
// why this takes a section OFFLINE rather than hiding a nav link.
export const prerender = false;

// `site` rides along with the sections rather than getting its own endpoint:
// one screen shows both, and two requests would let it render a state that has
// never existed — sections from one moment, the kill switch from another.
export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  // Switch STATE is an admin readout, not public data — anonymous callers
  // could otherwise enumerate which defences are up.
  assertSection(locals.actor, "website", "read");
  const mode = await siteMode();
  return Response.json({ offline: await offlineSections(), site: mode === "offline", mode });
});

// 🛑 THE KILL SWITCH. Its own verb, deliberately: taking the whole site down is
// not "a longer list of sections", it is a different decision with a different
// permission (superadmin, enforced in the service). `{ mode }` sets the one
// control with three states (Public, Signed-in only, Offline); `{ offline }`
// is the switch on its own, as the agent tool throws it.
export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const mode = body && typeof body === "object" ? (body as { mode?: unknown }).mode : undefined;
  if (mode !== undefined) {
    if (!isSiteMode(mode)) return Response.json({ error: "mode must be public, signed_in_only or offline" }, { status: 400 });
    const now = await setSiteMode(locals.actor, mode);
    return Response.json({ site: now === "offline", mode: now });
  }
  const wanted = body && typeof body === "object" ? (body as { offline?: unknown }).offline : null;
  if (typeof wanted !== "boolean") return Response.json({ error: "offline must be true or false" }, { status: 400 });
  return Response.json({ site: await setSiteOffline(locals.actor, wanted) });
});

export const PUT: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  // Built field by field from a known list, never spread: the request decides
  // WHICH sections, never what a section is.
  const wanted = body && typeof body === "object" ? (body as { offline?: unknown }).offline : null;
  // 🛑 Malformed input is a 400, never []: coercing junk to the empty list
  // would silently put every hidden section back ON.
  if (!Array.isArray(wanted)) return Response.json({ error: "offline must be a list of section keys" }, { status: 400 });
  const keys = wanted.filter((k): k is AppSectionKey => typeof k === "string" && (APP_SECTION_KEYS as readonly string[]).includes(k)) as AppSectionKey[];
  // The pages filed under a section come off and go back with it, so this is
  // the Website section's act, not the settings row's (services/site-pages.ts).
  return Response.json({ offline: await setSectionsOffline(locals.actor, keys) });
});

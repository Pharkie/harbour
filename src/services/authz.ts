// Authorisation primitives for the service layer. Authz is enforced in the
// services, not only at the REST edge, so the in-process SSR path cannot
// bypass it (tech-design.md, "API-first, but layered"). The middleware sets
// locals.actor from the session.
//
// The gates: `assertCan` (a capability, lib/capabilities.ts), `assertSection`
// (a whole section), `assertSuperadmin` (settings, role assignment) and
// `assertStaff` (any staff role but the Committee overview).

import type { APIRoute } from "astro";

import { KEY_CAPABILITY_LABELS } from "../lib/api-key-grants.js";
import { can, figuresOnly, holdsRole, rolesOf, roleCan, SECTION_COVERS, type AccessLevel, type Capability, type KeyGrants, type Level, type Section, type StaffRole, type Who } from "../lib/capabilities.js";
import { baseUrl } from "../lib/env.js";
import { joinAnd } from "../lib/format.js";

export type Role = StaffRole | "member";
// `id` is the actor's member id (present for real sessions; optional so test/
// stub actors can be `{ role }`). Services that audit *who* acted read it.
// `role` is their top role and `roles` every role they hold, whose sum is their
// access (lib/capabilities.ts, `Who`); an actor without `roles` holds `role`.
//
// `viaKey` is set when the request came with an API key rather than a session
// cookie (services/api-keys.ts): the same person and roles, named so the audit
// trail can say so and the escalation gates can refuse it. `viaKey.grants` is
// the key's own permissions: every capability gate answers from the lower of
// them and the roles (`grantsOf`, lib/capabilities.ts).
export type Actor = { id?: string; role: Role; roles?: readonly StaffRole[]; viaKey?: { id: string; name: string; grants: KeyGrants } } | null;

/**
 * 🛑 An API key never does what only a superadmin may: grant roles, set
 * passwords, change settings, touch keys or the AI access tick. Those stay
 * with a person signed in to Harbour. Called by `assertSuperadmin` and the
 * other escalation gates.
 */
export function assertNotViaKey(actor: Actor): void {
  if (actor?.viaKey) throw new ServiceError("forbidden", "This can't be done with an API key. Sign in to Harbour to do it.");
}

/**
 * The member themself, signed in. 🛑 Never a key: a key acts only through the
 * permissions it was given, so "it's their own record" opens nothing to one.
 */
export const isSelf = (actor: Actor, memberId: string | null | undefined): boolean => Boolean(actor?.id) && actor!.id === memberId && !actor!.viaKey;

export class ServiceError extends Error {
  constructor(
    public readonly code: "forbidden" | "not_found" | "invalid" | "rate_limited",
    message: string,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

/** HTTP status for a ServiceError code — keeps the union and the REST mapping
 *  moving together (use instead of hand-rolled `forbidden ? 403 : 404` ternaries). */
export const errorStatus = (code: ServiceError["code"]): number => ({ forbidden: 403, not_found: 404, invalid: 400, rate_limited: 429 })[code];

/**
 * Wrap a JSON API handler so any ServiceError it throws becomes the right HTTP
 * status via `errorStatus`, the one place the REST edge maps the error union.
 * Non-ServiceErrors re-throw to Astro's 500 handler. Only for handlers that
 * return `Response.json`, not binary or file routes.
 */
export const jsonRoute =
  (handler: APIRoute): APIRoute =>
  async (context) => {
    try {
      return await handler(context);
    } catch (err) {
      if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
      throw err;
    }
  };

/** True for anyone holding a staff role (admin-area access). Use at
 *  page/redirect edges. */
export const isStaff = (who: Who): boolean => rolesOf(who).length > 0;

/** Any staff role but the Committee overview, which holds figures and no person
 *  (`figuresOnly`) — for personal admin tools that aren't section-scoped (saved
 *  views). Throws ServiceError("forbidden") otherwise. */
export function assertStaff(actor: Actor): void {
  if (!isStaff(actor) || figuresOnly(actor)) throw new ServiceError("forbidden", "Admin access required");
}

/**
 * Somebody is signed in — the weakest gate there is, and the only one a
 * self-service route can apply BEFORE it has read the request body.
 *
 * 🛑 IT IS NOT AN AUTHORISATION DECISION, and it does not replace one. Routes
 * where the real rule is ownership of a particular row (a member's own CPD
 * evidence, their own photograph) cannot decide anything until they have read
 * the body that names the row, but they can refuse an anonymous caller before
 * buffering their upload. The service's own ownership check still decides.
 * tests/unit/multipart-authz-chokepoint.test.ts enforces the ordering.
 */
export function assertSignedIn(actor: Actor): void {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in to continue");
}

/**
 * The gate for the one kind of upload ANYBODY may send: a public form with a
 * file question (the call for proposals, which guests may answer). There is
 * nobody to authorise, so what can be decided before the body is read is how
 * much of it there may be: a request that declares no length, or more than
 * `maxBytes`, is refused unread.
 *
 * 🛑 IT IS THE FOURTH GATE SHAPE in tests/unit/multipart-authz-chokepoint.test.ts.
 * The route still checks that the call is open and throttles the sender before
 * it calls this.
 */
export function assertPublicUpload(request: Request, maxBytes: number): void {
  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (!Number.isFinite(declared) || declared < 0) throw new ServiceError("invalid", "Send the form again.");
  if (declared > maxBytes) throw new ServiceError("invalid", "Those files are larger than this form takes.");
}

/** Full-access (superadmin) only — settings, role assignment. */
export function assertSuperadmin(actor: Actor): void {
  assertNotViaKey(actor);
  if (!holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Superadmin access required");
}

/**
 * The section gate: actor must hold `level` (read|write) on the whole of
 * `section`, as `SECTION_COVERS` in lib/capabilities.ts derives it.
 *
 * 🛑 `level` HAS NO DEFAULT, ON PURPOSE: an action that changes anything asserts
 * "write", so a role that reads a section cannot send or delete in it (#736).
 * tests/unit/assert-section-level.test.ts holds it.
 */
export function assertSection(actor: Actor, section: Section, level: Level): void {
  // Settings (tiers, system emails, the audit log among them) are a
  // person signed in to Harbour's, never an API key's.
  if (section === "settings") assertNotViaKey(actor);
  if (!roleCan(actor, section, level)) throw sectionRefusal(actor, section, level);
}

/** The refusal `assertSection` throws: for a key, naming what it lacks. For a
 *  gate of a service's own that asks a section (services/event-access.ts). */
export const sectionRefusal = (actor: Actor, section: Section, level: Level): ServiceError =>
  refusal(actor, Object.entries(SECTION_COVERS[section][level]) as [Capability, AccessLevel][]);

/** The refusal for a key whose own grant is the limit, where the owner's role
 *  would pass on this record (a Conference organiser's conference): it names
 *  what the key lacks, never the role. */
export const keyGrantRefusal = (actor: Actor, section: Section, level: Level): ServiceError => {
  const needs = Object.entries(SECTION_COVERS[section][level]) as [Capability, AccessLevel][];
  const missing = needs.filter(([cap, l]) => !can(actor, cap, l));
  if (!actor?.viaKey || missing.length === 0) return refusal(actor, needs);
  return new ServiceError("forbidden", `This key doesn't have ${namedGrants(missing)}. Its owner can add it under API keys on their Harbour account page: ${baseUrl()}/account#api-keys`);
};

const namedGrants = (list: readonly [Capability, AccessLevel][]) => joinAnd(list.map(([cap, level]) => `${KEY_CAPABILITY_LABELS[cap]}: ${level === "edit" ? "Edit" : "View"}`));

const NO_ACCESS = "You don't have access to this area";

/**
 * 🛑 A KEY IS TOLD WHICH PERMISSION IT LACKS, AND WHOSE IT IS TO GIVE. The
 * agent passes it on: a permission the owner's role holds is added to the key
 * on their account page; one the role lacks is no key's to have. Signed in, a
 * person is told what they always were.
 */
function refusal(actor: Actor, needs: readonly [Capability, AccessLevel][]): ServiceError {
  if (!actor?.viaKey) return new ServiceError("forbidden", NO_ACCESS);
  const owner = { ...actor, viaKey: undefined };
  const missing = needs.filter(([cap, level]) => !can(actor, cap, level));
  const named = namedGrants;
  const roleLacks = missing.filter(([cap, level]) => !can(owner, cap, level));
  if (roleLacks.length > 0) return new ServiceError("forbidden", `The key's owner's role doesn't include ${named(roleLacks)}, so no key of theirs can have it. Another staff role does this in Harbour.`);
  if (missing.length === 0) return new ServiceError("forbidden", NO_ACCESS);
  return new ServiceError("forbidden", `This key doesn't have ${named(missing)}. Its owner can add it under API keys on their Harbour account page: ${baseUrl()}/account#api-keys`);
}

/**
 * The capability gate: actor must hold `cap` at `level` ("read" or "edit"), as
 * the ACCESS table in lib/capabilities.ts says: one kind of information, where
 * `assertSection` asks for a whole section (docs/staff-permissions.md §2.5).
 *
 * `level` has no default, for the reason `assertSection`'s has none. A scoped
 * grant (the Conference organiser's conferences) is refused here: a gate that
 * reads the record decides those, as `assertEventAccess` does.
 */
export function assertCan(actor: Actor, cap: Capability, level: AccessLevel): void {
  if (!can(actor, cap, level)) throw refusal(actor, [[cap, level]]);
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// STRUCTURAL GUARANTEE: an upload route decides who may upload BEFORE it reads
// the upload.
//
// The service asserts behind the upload routes are real authorisation, but
// they run after the whole multipart body has been buffered (100 MB for a
// journal PDF, 50 MB for a galley), too late to stop an unauthorised request
// costing that memory and a full body read first. So every route that lifts a
// file out of a body puts a gate above the read, the way
// `api/journal/preview.ts` does: `if (!isStaff(...)) return 403` on the first
// line, then the body.
//
// 🛑 THE RULE IS ABOUT ORDER, WHICH IS WHY NOTHING ELSE CATCHES IT. A route can
// be correctly authorised and still read first. A reviewer reading top to
// bottom sees an assert and moves on; the defect is where the assert is, and
// the only cheap way to see that is to compare two offsets in the file.
//
// Adding an upload route? Put a gate above the body read. It does not have to be
// the whole decision — for a self-service route the decision needs the row id
// out of the form, so `assertSignedIn` / the signed-in redirect is all there is,
// and it is enough to refuse an anonymous upload before reading it.
//
// ── THE CONTROLS ─────────────────────────────────────────────────────────────
// Statically, against `journal/from-pdf.ts`: moving the gate below the body read
// fails this suite with both offsets in the message; deleting it fails with the
// "no gate above it" message.
//
// And behaviourally, against a running dev server, which is the control that
// shows the rule is about ORDER and not about the presence of an assert. An
// anonymous POST carrying `Content-Type: multipart/form-data` and a body that
// cannot be parsed:
//   gate below the body read → 500  (the parse throws before anyone is asked who they are)
//   gate above it            → 403
// Same route, same request, one line moved.

const API = fileURLToPath(new URL("../../src/pages/api", import.meta.url));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

/**
 * Comments stripped, for the reason the membership chokepoint strips them: this
 * repo argues with itself at length in prose, and every route touched by this
 * rule now carries a comment SAYING it reads the body after the gate. A grep
 * that counted those comments as code would find the gate in the docstring and
 * pass a file that had lost it.
 */
const codeOf = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** Anything that pulls the request body into memory. `formData()` is the
 *  multipart one; the others are here so a route cannot dodge the rule by
 *  reading the bytes a different way. */
const BODY_READ = /\brequest\s*\.\s*(formData|arrayBuffer|blob|text|json)\s*\(/;

/**
 * The recognised gate forms, and there are deliberately few.
 *
 *   1. the `services/authz.ts` assertions — they throw, so they cannot be
 *      written and then ignored. `assertCan(` is one of them: the capability
 *      gate (docs/staff-permissions.md §2.5) for a section split by kind of
 *      information, as the UKCP file is (`api/accreditation/[id]/admin-items.ts`);
 *   2. `if (!isStaff(` — the shape api/journal/preview.ts uses;
 *   3. `if (!locals.actor?.id)` — the shape the HTML-form routes use, because
 *      they answer with a 303 to /sign-in rather than a JSON 403.
 *   4. `assertPublicUpload(` — a form ANYBODY may send with a file (the call
 *      for proposals, where guests are allowed). Nobody to authorise, so the
 *      gate refuses a body that declares no length or more than the form can
 *      take, unread (services/authz.ts).
 *   5. `assertEventAccess(` / `assertEventsReach(` / `assertEventsChange(` — the Events gates
 *      (services/event-access.ts). They throw like the authz assertions; they
 *      live apart because the per-event one reads the event's category, which
 *      is what lets a Conference organiser through on a conference and nowhere
 *      else.
 *
 * A route that wants another shape adds it here, deliberately, rather than
 * inventing one this file cannot see.
 */
const GATE = new RegExp(
  [
    /\b(?:assertSection|assertCan|assertStaff|assertSuperadmin|assertSignedIn|assertPublicUpload|assertLibraryUpload)\s*\(/.source,
    /\b(?:assertEventAccess|assertEventsReach|assertEventsChange)\s*\(/.source,
    /if\s*\(\s*!\s*isStaff\s*\(/.source,
    /if\s*\(\s*!\s*locals\.actor\?\.id\s*\)/.source,
  ].join("|"),
);

/** A handler that lifts a file out of the body — the ones where the ordering
 *  costs megabytes rather than bytes. */
const READS_A_FILE = /instanceof\s+File\b/;

const ROUTES = walk(API)
  .map((p) => ({ rel: relative(API, p).split(sep).join("/"), code: codeOf(readFileSync(p, "utf8")) }))
  .filter((f) => READS_A_FILE.test(f.code));

describe("multipart routes authorise before they read the body", () => {
  // If this drops to nothing the suite below is vacuously green, which is how a
  // chokepoint test quietly stops being one.
  it("finds the upload routes at all", () => {
    expect(ROUTES.length, "no file-upload routes found under src/pages/api — the detector has stopped detecting").toBeGreaterThanOrEqual(12);
  });

  it.each(ROUTES.map((r) => r.rel))("%s gates before it reads the body", (rel) => {
    const { code } = ROUTES.find((r) => r.rel === rel)!;
    const body = code.search(BODY_READ);
    const gate = code.search(GATE);
    expect(gate, `${rel} reads a multipart body with no authorisation gate above it. Add one — assertCan(...) or assertSection(...) for a staff route, assertSignedIn(...) or the /sign-in redirect for self-service.`).toBeGreaterThanOrEqual(0);
    expect(
      gate,
      `${rel} authorises AFTER reading the body (gate at ${gate}, body read at ${body}). ` +
        `The service's own assert is not enough: it cannot be reached until the whole upload has been buffered, ` +
        `so an unauthorised request still costs the full file. Move the gate above the body read.`,
    ).toBeLessThan(body);
  });

  // The public one, named because the detector above cannot see it: the route
  // hands the posted entries to the service, which is where a File is told
  // apart from text, so it carries no `instanceof File` of its own. It is the
  // only upload route with no one to authorise, which is the last place to
  // leave the ordering unchecked.
  it("api/events/[id]/proposals.ts, the public upload, gates before it reads the body", () => {
    const code = codeOf(readFileSync(join(API, "events/[id]/proposals.ts"), "utf8"));
    expect(code.search(/\bassertPublicUpload\s*\(/), "the proposal route has lost its size gate").toBeGreaterThanOrEqual(0);
    expect(code.search(GATE)).toBeLessThan(code.search(BODY_READ));
  });

  // The exemplar, named so that deleting the pattern from the one route that
  // always had it is red rather than silent.
  it("api/journal/preview.ts still shows the ordering", () => {
    const code = codeOf(readFileSync(join(API, "journal/preview.ts"), "utf8"));
    expect(code.search(GATE)).toBeGreaterThanOrEqual(0);
    expect(code.search(GATE)).toBeLessThan(code.search(BODY_READ));
  });
});

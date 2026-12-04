import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// STRUCTURAL GUARANTEE: no screen invents its own idea of a member.
//
// A member is somebody with a current, paid membership. Having a login does
// not count, having been a member does not count, and lapsed, archived and
// erased records do not count. ONE file defines that,
// src/services/membership-check.ts, and these greps make using it an enforced
// invariant rather than a convention. A convention does not hold: writing
// `actor?.id` ("has an account") is easier than finding the helper, and it
// sells a former member the members' rate on a ticket.
//
// Adding a members-only feature? Call `isCurrentMember`. If you find yourself
// typing `eq(memberships.status, "active")` next to an actor, you are writing
// a second definition.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/** The one file allowed to define what a member is. */
const OWNER = "services/membership-check.ts";

/**
 * The gates that must be asking it, and WHICH form each one asks. Named
 * individually, so DELETING a call is red rather than quietly reducing this to a
 * test that one file imports itself.
 *
 * Each is a gate where a hand-written copy of the rule would sell, show or hand
 * something to a non-member: the content gates, ticket pricing, the
 * Society-administered UKCP renewal, the attendee list (which must not count anyone
 * who EVER held a membership among the members in the room), the welcome link
 * and the public directory.
 *
 * The form is named because the owner exports one for a person, one for a list
 * of them and one as a SQL fragment, and a screen with a list in front of it
 * reaches for the batch. Asserting the literal string `isCurrentMember` against
 * a file that legitimately calls `currentMemberIds` is how a test starts
 * teaching people to write the copy.
 */
const USERS: ReadonlyArray<readonly [rel: string, predicate: string]> = [
  ["services/site-media.ts", "isCurrentMember"], // members-only documents (the newsletter archive)
  ["services/journal.ts", "isCurrentMember"], // the journal paywall
  ["services/event-recordings.ts", "isCurrentMember"], // recordings released to members
  ["services/events-booking.ts", "isCurrentMember"], // ticket tiers + member-only events — the money one
  ["services/accreditation-member.ts", "isCurrentMember"], // Society-administered UKCP renewal
  ["services/event-attendees.ts", "currentMemberIds"], // the door list's Members / Non-members split
  // `requestWelcomeLink` gates on membership: somebody whose membership lapsed
  // years ago must not be handed an account by typing their address in. A file
  // absent from this list is a file this suite does not read, so a hand-written
  // query there, one clause short of the rule, goes unseen. Adding a
  // members-only gate? Add it here in the same commit.
  ["services/password-reset.ts", "hasCurrentMembership"], // the welcome link
  // 🛑 A LIST QUESTION, WHICH IS WHY IT NEEDS THE SQL FORM. The public directory
  // cannot ask `isCurrentMember`: it filters the whole population in one
  // statement. A hand-written `_ms.status = 'active'` there gets the paid-through
  // rule wrong. A member who switches auto-renewal off reads `cancelled` from the
  // day they click, and would drop out of Find a therapist months before the
  // listing they paid for runs out, while their own account page, which asks the
  // shared predicate, says they are listed.
  //
  // `liveMembership` is the SQL fragment the owner exports for exactly this:
  // a gate that needs the rule inside a bigger query composes it rather than
  // spelling it out.
  ["services/directory.ts", "liveMembership"], // Find a therapist
];

/**
 * The files that must NOT hold their own copy of the query.
 *
 * Re-inlining `eq(memberships.status, "active")` in any of them is how a
 * second definition of "member" grows back.
 *
 * 🛑 NOT a blanket ban on the string. Plenty of files legitimately ask about
 * membership status in bulk — the lapse job, renewal reminders, the reports, the
 * directory's `exists(...)`. Those are LIST questions, not "may this person, the
 * one making this request, have this thing?". The ban is scoped to the gates.
 */
const NO_INLINE_QUERY = USERS.map(([rel]) => rel);

/**
 * 🛑 THE DOCUMENTED EXCEPTIONS — places that count people on a tier WITHOUT
 * asking the predicate, on purpose.
 *
 * Everything above pushes one way: a screen that says "member" must ask
 * `services/membership-check.ts`. Followed far enough that turns into a rule
 * that every tier figure counts current members, and the People rail is the one
 * place where that would be a loss rather than a fix. Its Membership tier group
 * is a FILTER, narrowed by the Status facet directly above it, and ticking
 * "Student member" with nothing else is how the office finds a lapsed student.
 *
 * So they are named, with the reason, and the reason is asserted to still be in
 * the file — a session tidying `liveMembership(now)` into every tier count has
 * to delete an entry here to do it, which means reading why it exists.
 */
const DOCUMENTED_EXCEPTIONS: ReadonlyArray<readonly [rel: string, why: string]> = [
  // The count itself. `facetCount({ tiers: [] }, (p) => p.member?.tier === t.slug)`.
  ["admin/PeopleList.tsx", "the Membership tier facet counts everyone whose membership names the tier, former members included, because it is a filter rail the Status facet above it narrows and it is how the office finds a lapsed student"],
  // The matcher that count shares with the rows it filters, so the number the
  // rail promises and the list it delivers are one predicate (docs/facets.md).
  ["lib/people-filter.ts", "the shared tier matcher tests the tier alone, so the rail's count and the rows behind it stay the same question"],
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

const FILES = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split(sep).join("/"),
  src: readFileSync(p, "utf8"),
}));

const fileFor = (rel: string) => {
  const f = FILES.find((x) => x.rel === rel);
  expect(f, `${rel} is missing`).toBeTruthy();
  return f!;
};

/**
 * The file with its comments taken out.
 *
 * These rules are about what the CODE does, and this repo documents its
 * reasoning at length — the owner's own comment has to be able to say "each
 * gate applies its own roleCan(...) before calling this" without the grep
 * reading that as a role bypass. Naming the thing you must not do is how the
 * next reader learns the rule; failing the build for naming it would teach them
 * to stop writing the comment.
 */
const codeOf = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("membership predicate chokepoint", () => {
  it("the owner exists and exports all four forms", () => {
    const { src } = fileFor(OWNER);
    expect(src).toContain("export async function isCurrentMember");
    expect(src).toContain("export async function hasCurrentMembership");
    expect(src).toContain("export async function currentMemberIds");
    // The SQL fragment, for a gate whose question is a whole population rather
    // than one person — the form the public directory needs.
    expect(src).toContain("export function liveMembership");
  });

  // 🛑 PAID-THROUGH COUNTS. Turning off auto-renewal writes `cancelled` on the
  // day of the click with `cancel_at` = the end of the period already paid for,
  // so `cancelled` is the state of the MANDATE and not of the membership.
  // Somebody who cancels in month two of twelve is a member for ten more months.
  //
  // Asserted structurally as well as behaviourally (the integration suite has
  // the four cases) because the failure mode is a file quietly going back to
  // `status = 'active'`, which reads as tidier and is wrong.
  it("the predicate counts a membership paid through to a future date", () => {
    const code = codeOf(fileFor(OWNER).src);
    expect(code, "a cancelled membership must be considered, not excluded by status alone").toContain('"cancelled"');
    expect(code, "the paid-through rule needs cancel_at").toContain("cancelAt");
    expect(code, "…and current_period_end as its fallback").toContain("currentPeriodEnd");
  });

  // The archive guard and the membership predicate are the same idea asked
  // twice: member-archive.ts refuses to file away a paid-through member, so the
  // content gates must treat that member as current too. One fragment, both
  // callers.
  it("the archive guard asks the shared fragment rather than its own copy", () => {
    const { src } = fileFor("services/member-archive.ts");
    expect(src, "member-archive must import liveMembership").toContain("liveMembership");
    expect(new RegExp("\\bliveMembership\\s*\\(").test(codeOf(src)), "…and call it").toBe(true);
  });

  // 🛑 THE CALL, NOT THE NAME — and the difference is the whole test.
  //
  // `expect(src).toContain(predicate)` alone is satisfied by the IMPORT LINE.
  // Replacing `return isCurrentMember(actor);` in services/accreditation-member.ts with
  // `return !!actor?.id;`, the exact bug this suite exists for, leaves the import
  // in place, and nothing else catches it: eslint's unused-import rule is a
  // warning, the gate sets no `--max-warnings`, and tsconfig has no
  // `noUnusedLocals`. So the suite asserts the call.
  //
  // Comments are stripped first for the reason `codeOf` exists: this file's
  // subjects document their own reasoning, and a docstring naming the helper is
  // not a call to it.
  it.each(USERS)("%s asks the shared predicate", (rel, predicate) => {
    const { src } = fileFor(rel);
    expect(src, `${rel} must import ${predicate} from ${OWNER}`).toContain(predicate);
    const calls = new RegExp(`\\b${predicate}\\s*\\(`).test(codeOf(src));
    expect(
      calls,
      `${rel} imports ${predicate} but never calls it — an unused import is not a gate. ` +
        `Call ${predicate}(…); writing \`actor?.id\` instead is how the ticket-pricing bug was written.`,
    ).toBe(true);
  });

  it.each(NO_INLINE_QUERY)("%s holds no hand-written copy of the query", (rel) => {
    const { src } = fileFor(rel);
    expect(codeOf(src), `${rel} must ask ${OWNER}, not query memberships.status itself`).not.toContain("memberships.status");
  });

  // 🛑 A QUERY WITH NO `status` IN IT AT ALL passes the grep above. Selecting
  // every membership row for the people in the room, whatever it says, and
  // calling the answer "member" counts lapsed members at the door. So for this
  // file the rule is the stronger one it can afford: it does not read the
  // membership table itself, at all. There is nothing it needs from it that
  // `currentMemberIds` does not answer.
  it("the attendee list does not reach into the membership table at all", () => {
    const { src } = fileFor("services/event-attendees.ts");
    expect(codeOf(src), "the door list asks currentMemberIds; a query of its own is how 'lapsed counts' came back").not.toMatch(/\bmemberships\b/);
  });

  // 🛑 PRICE FOLLOWS MEMBERSHIP, NOT ROLE. Staff read gated content by role,
  // which is right, and each gate applies its own `roleCan(...)` BEFORE calling
  // the predicate. But a staff account is an administrative privilege, not a
  // paid subscription, so it must never buy a ticket at the members' rate. The
  // moment this predicate grows a role bypass, every price in the product
  // inherits it silently.
  it("the predicate itself has no role bypass", () => {
    const code = codeOf(fileFor(OWNER).src);
    for (const bypass of ["roleCan", "isStaff", "superadmin"]) {
      expect(code, `${OWNER} must not consider roles — price follows membership, not role`).not.toContain(bypass);
    }
  });

  // The predicate excludes archived and erased records itself, rather than
  // relying on an invariant in a different file to keep them out.
  it("the predicate excludes archived and erased records", () => {
    const { src } = fileFor(OWNER);
    expect(src, "archived must not count").toContain("filingState");
    expect(src, "erased must not count").toContain("deletedAt");
  });

  // 🛑 THE OTHER DIRECTION, AND IT IS A REAL RISK RATHER THAN A COURTESY. Every
  // assertion above says "ask the predicate", and a session applying that to the
  // tier counts would be tidying rather than fixing: the People rail would stop
  // being able to find a lapsed student, and nothing would go red.
  it.each(DOCUMENTED_EXCEPTIONS)("%s counts on the tier alone, deliberately", (rel, why) => {
    const { src } = fileFor(rel);
    for (const predicate of ["liveMembership", "isCurrentMember", "currentMemberIds", "hasCurrentMembership"]) {
      expect(codeOf(src), `${rel} must NOT narrow its tier count to current members — ${why}`).not.toContain(predicate);
    }
    // …and the reason has to be where the next reader is, not only in this
    // list. Deleting the comment is the first move of the change this guards
    // against, so it fails here before the count does.
    expect(src, `${rel} must carry the TIER ALONE note that makes it an exception`).toContain("TIER ALONE");
  });

  // The count expression itself, because the ban above is on a NAME and the way
  // to break this without typing one is to narrow the option predicate — a
  // `&& isMembershipStatus(p.member.status)` reads as a tidy-up and empties the
  // rail of exactly the people it is used to find.
  it("the People rail's Membership tier count is every person on the tier", () => {
    const { src } = fileFor("admin/PeopleList.tsx");
    expect(codeOf(src), "the tier facet's option predicate tests the tier and nothing else").toContain(
      "facetCount({ tiers: [] }, (p) => p.member?.tier === t.slug)",
    );
  });

  // The client half of ticket pricing. The booking panel decides tier
  // eligibility from `isMember`, resolved on the server. Deciding it from
  // `signedIn` un-greys the member rate for anyone with a login.
  it("the booking panel gates tiers on membership, not on having a session", () => {
    const { src } = fileFor("components/EventBooking.tsx");
    expect(src, "EventBooking must take an isMember prop").toContain("isMember: boolean");
    expect(codeOf(src), "tier eligibility must not be decided by signedIn").not.toContain('audience === "members" ? signedIn');
    const page = fileFor("pages/events/[slug].astro");
    expect(page.src, "the event page must pass isMember").toContain("isMember={isMember}");
  });
});

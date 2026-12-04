import { describe, expect, it } from "vitest";

import { ONBOARDING_STEP_KEYS, wizardStepHref, type WizardMode } from "../../src/lib/onboarding-steps";
import { renewalNoticeCopy, type RenewalNoticeKind } from "../../src/lib/renewal-notice";
import {
  funnelCandidate,
  funnelExempt,
  isRequiredActionPath,
  pageRequest,
  REQUIRED_ACTION_OWNED,
  REQUIRED_ACTION_ROUTES,
  showsRenewalBanner,
} from "../../src/lib/required-actions";
import { safeNextPath } from "../../src/lib/safe-redirect";

/** Every mode, and the type check fails if one is added and not listed here. */
const WIZARD_MODES = Object.keys({ welcome: true, renew: true } satisfies Record<WizardMode, true>) as WizardMode[];

/**
 * THE FUNNEL'S ONE SAFETY PROPERTY: it cannot build a redirect loop.
 *
 * 🛑 A LOOP HERE LOCKS OUT THE WHOLE MEMBERSHIP AT ONCE, which is what makes it
 * worth a file of its own. Every member's every page request passes through this
 * rule; a wrong exemption is not a bug one person hits on one screen, it is 700
 * people unable to reach anything, on a site whose only other way in is an
 * administrator who is also a member.
 *
 * The proof is structural rather than by example. The interception fires only on
 * a path no interrupt OWNS, and every URL the resolver can produce is inside the
 * routes its own kind owns — so the destination is, by construction, a page that
 * cannot redirect. That is asserted below over the whole step list rather than
 * over the two or three URLs that happen to be reachable today, so a step added
 * to the wizard later is covered without anybody remembering this file.
 */
describe("the funnel cannot loop", () => {
  it("🛑 every URL the resolver can produce is a path the funnel leaves alone", () => {
    // The resolver only ever answers `wizardStepHref(mode, step)` — the two
    // interrupts differ in which mode, not in how they build a URL. So the set
    // of possible destinations is every step of every mode, and all of them
    // have to be exempt.
    for (const mode of WIZARD_MODES) {
      for (const step of ONBOARDING_STEP_KEYS) {
        const href = wizardStepHref(mode, step);
        expect(funnelExempt(href), `${href} is a place the funnel sends people, so it must never redirect them on`).toBe(true);
      }
    }
  });

  it("🛑 every path an interrupt owns is exempt, including its own root", () => {
    for (const [kind, paths] of Object.entries(REQUIRED_ACTION_ROUTES)) {
      for (const p of paths) {
        expect(funnelExempt(p), `${kind} owns ${p}`).toBe(true);
        expect(isRequiredActionPath(p), `${kind} owns ${p}`).toBe(true);
      }
    }
  });

  it("🛑 an interrupt's routes are its own — two entries must not share a tree", () => {
    // Sharing would make "am I already inside MY action?" unanswerable, and the
    // day a third interrupt is added is the day somebody reaches for "/welcome"
    // again because it is already exempt.
    expect(new Set(REQUIRED_ACTION_OWNED).size, "two interrupts own the same path").toBe(REQUIRED_ACTION_OWNED.length);
  });
});

describe("what the funnel leaves alone", () => {
  it("🛑 never blocks the doors a member needs in order to authenticate", () => {
    for (const p of ["/sign-in", "/sign-in/verify", "/forgot-password", "/reset-password/abc123", "/api/auth/login", "/api/auth/logout"]) {
      expect(funnelExempt(p), `${p} must stay reachable or there is no way in`).toBe(true);
    }
  });

  it("🛑 never blocks a consent link — the Society must not be harder to leave than to join", () => {
    for (const p of ["/unsubscribe", "/email-preferences"]) {
      expect(funnelExempt(p), `${p} is a member exercising a choice about what we send them`).toBe(true);
    }
  });

  it("🛑 never spends a one-time token on a redirect", () => {
    for (const p of ["/verify-email/tok", "/confirm-supervision/tok", "/confirm-email/tok", "/welcome/abc123"]) {
      expect(funnelExempt(p), `${p} carries a token that a redirect would waste`).toBe(true);
    }
  });

  it("leaves the admin alone, as a place rather than as a person", () => {
    // A registrar whose own membership falls due must still reach the screen
    // they fix other people's renewals on. They are funnelled everywhere else.
    expect(funnelExempt("/admin"), "/admin").toBe(true);
    expect(funnelExempt("/admin/website"), "/admin/website").toBe(true);
  });

  it("🛑 matches on a SEGMENT, so a public path cannot inherit an exemption", () => {
    // "/renewals" is not "/renew"; "/administrators" is not "/admin"; and
    // "/welcomes" is nobody's wizard.
    for (const p of ["/renewals", "/administrators", "/welcomes", "/sign-in-help", "/journal"]) {
      expect(funnelExempt(p), `${p} must be funnelled like any other page`).toBe(false);
    }
  });

  it("funnels the public site, which is the whole point", () => {
    for (const p of ["/", "/journal", "/journal/some-article", "/events", "/find-a-therapist", "/account", "/account/details", "/membership"]) {
      expect(funnelExempt(p), `${p} is somewhere a member goes instead of doing what they owe`).toBe(false);
    }
  });
});

describe("which requests may be intercepted at all", () => {
  const page = { method: "GET", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", pathname: "/journal" };

  it("intercepts a document navigation", () => {
    expect(funnelCandidate(page)).toBe(true);
  });

  it("🛑 never a write — a 303 in front of a POST loses the body", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(funnelCandidate({ ...page, method }), `${method} must not be intercepted`).toBe(false);
    }
  });

  it("🛑 never an asset or a programmatic caller — they do not ask for HTML", () => {
    expect(funnelCandidate({ ...page, accept: "text/css,*/*;q=0.1" }), "a stylesheet").toBe(false);
    expect(funnelCandidate({ ...page, accept: "image/avif,image/webp,*/*" }), "an image").toBe(false);
    expect(funnelCandidate({ ...page, accept: "application/json" }), "a JSON caller").toBe(false);
    expect(funnelCandidate({ ...page, accept: "*/*" }), "curl, or a fetch with no Accept").toBe(false);
    expect(funnelCandidate({ ...page, accept: null }), "no Accept header at all").toBe(false);
  });

  it("🛑 never an API route, even one asking for HTML", () => {
    expect(funnelCandidate({ ...page, pathname: "/api/members" })).toBe(false);
  });
});

describe("where the funnel may send somebody back to", () => {
  it("🛑 refuses an off-origin return target — an open redirect here is a phishing tool", () => {
    // `safeNextPath` is the sign-in's own guard and asks the URL PARSER rather
    // than testing the string: "/\evil.com" resolves to https://evil.com/ in
    // every browser and passes a startsWith check. Asserted here because the
    // funnel is a second consumer of it, and a second consumer is how a guard
    // ends up reimplemented.
    for (const bad of ["https://evil.test/x", "//evil.test/x", "/\\evil.test", "evil.test", ""]) {
      expect(safeNextPath(bad), `${JSON.stringify(bad)} must not be honoured`).toBeNull();
    }
    expect(safeNextPath("/journal/an-article?page=2")).toBe("/journal/an-article?page=2");
  });

  it("🛑 a return target must never point back into a wizard", () => {
    // The funnel itself cannot produce one — it never fires on a path an
    // interrupt owns — but a hand-made link can, and finishing the journey by
    // starting it again is the loop wearing a different coat.
    expect(isRequiredActionPath("/renew/step/details")).toBe(true);
    expect(isRequiredActionPath("/welcome/step/done")).toBe(true);
    expect(isRequiredActionPath("/journal")).toBe(false);
  });
});

describe("renewal is a banner, not a redirect", () => {
  it("🛑 the welcome is the funnel's only interrupt, and renewal is not one", () => {
    expect(Object.keys(REQUIRED_ACTION_ROUTES)).toEqual(["welcome"]);
    expect(REQUIRED_ACTION_OWNED).not.toContain("/renew");
  });

  it("still leaves the renewal journey alone, and still remembers its `next`", () => {
    expect(funnelExempt("/renew"), "/renew").toBe(true);
    expect(funnelExempt("/renew/step/card"), "/renew/step/card").toBe(true);
    expect(isRequiredActionPath("/renew/step/done")).toBe(true);
  });

  it("draws the banner everywhere but the wizards, the admin included", () => {
    for (const p of ["/", "/journal/an-article", "/account", "/admin", "/admin/people", "/renewals"]) {
      expect(showsRenewalBanner(p), p).toBe(true);
    }
    for (const p of ["/renew", "/renew/step/card", "/welcome/step/details"]) {
      expect(showsRenewalBanner(p), p).toBe(false);
    }
  });

  it("asks only about pages a person is looking at", () => {
    const page = { method: "GET", accept: "text/html", pathname: "/admin/people" };
    expect(pageRequest(page)).toBe(true);
    expect(pageRequest({ ...page, pathname: "/api/members" })).toBe(false);
    expect(pageRequest({ ...page, method: "POST" })).toBe(false);
    expect(pageRequest({ ...page, accept: "application/json" })).toBe(false);
  });

  it("gives every branch of renewalIsDue its own line, naming the date where there is one", () => {
    const kinds: RenewalNoticeKind[] = ["manual", "auto", "free-year", "overdue", "life"];
    const lines = kinds.map(
      (kind) => renewalNoticeCopy({ kind, date: kind === "life" ? null : "1 December", ...(kind === "overdue" ? { endsOn: "31 December" } : {}) }).line,
    );
    expect(new Set(lines).size, "one line per branch").toBe(kinds.length);
    expect(lines[0]).toBe("Your membership is due for renewal on 1 December.");
    for (const [i, line] of lines.entries()) {
      if (kinds[i] !== "life" && kinds[i] !== "overdue") expect(line, kinds[i]).toContain("1 December");
    }
  });

  it("🛑 tells an overdue member the day it ends, and when it was due", () => {
    const copy = renewalNoticeCopy({ kind: "overdue", date: "1 December", endsOn: "31 December" });
    expect(copy.line).toBe("Your membership ends on 31 December unless you renew.");
    expect(copy.why).toBe("Your renewal was due on 1 December.");
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// Properties of the member-facing account forms that are invisible in review
// and cannot be caught by typecheck. Each is asserted against the real file,
// not a copy of the assumption that would break it.

const read = (...p: string[]): string => readFileSync(join(process.cwd(), ...p), "utf8");

/** The member's renewal page as one text: the page, which holds the scripts,
 *  the components each state and step is drawn by, and the display helpers
 *  they share. */
const RENEWAL_PARTS = join("src", "components", "account", "accreditation");
const renewalPage = (): string =>
  [
    read("src", "pages", "account", "accreditation.astro"),
    ...readdirSync(join(process.cwd(), RENEWAL_PARTS)).sort().map((f) => read(RENEWAL_PARTS, f)),
    read("src", "lib", "accreditation-display.ts"),
  ].join("\n");

/** Astro/JSX comments out, so an assertion about markup can't be satisfied — or
 *  defeated — by the comment that explains it. */
const stripComments = (src: string): string =>
  src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the renewal wizard survives having no JavaScript", () => {
  // Browsers' UA stylesheets carry `[hidden] { display: none !important }`, and a
  // UA !important beats an author one — so the page's <noscript> override
  // (`[data-tab-panel] { display: block !important }`) can never reveal a panel
  // hidden with the attribute. With JS off the renewal would stop at step 1 of 7,
  // with no route to Declarations, Insurance, Hours, Supervision, CPD or Submit.
  // The tablist rule in the same block works, which is exactly why such markup
  // looks right.
  const page = renewalPage();

  it("hides inactive steps with a class the noscript override can beat, never with `hidden`", () => {
    // The annual renewal's six steps, the five-year's two more, and Review,
    // whose number follows the last step.
    const panels = page.match(/data-tab-panel=(?:"\d"|\{review\})[^>]*/g) ?? [];
    expect(panels.length).toBe(9);
    // The bare `hidden` ATTRIBUTE — not the substring, which "wizard-step-hidden"
    // contains, so a substring match would let this assertion pass itself.
    for (const tag of panels) expect(tag).not.toMatch(/\shidden(?=[\s>=]|$)/);
    expect(page).toContain(".wizard-step-hidden { display: none; }");
  });

  it("toggles that class rather than the attribute", () => {
    expect(page).toContain('classList.toggle("wizard-step-hidden"');
    expect(page).not.toMatch(/p\.hidden\s*=/);
  });

  it("carries the noscript override as a LINKED stylesheet, not an inline <style>", () => {
    // Astro's style-src is per-build hashes plus 'self', with no 'unsafe-inline'
    // — a raw <style> inside <noscript> is passed through unhashed and the
    // browser drops it. `astro dev` applies no policy, so an inline version looks
    // right locally and only CI, which runs the built server, can see it. 'self'
    // allows a file from public/.
    expect(page).toContain('<noscript><link rel="stylesheet" href="/renewal-no-js.css" /></noscript>');
    // Assert on MARKUP, not prose: the comment explaining this contains the
    // string "<noscript><style>", and a plain match on the file would find it —
    // a guard that passes or fails on its own explanation is worth nothing.
    expect(stripComments(page)).not.toMatch(/<noscript>(?:(?!<\/noscript>)[\s\S])*<style/);
    const css = read("public", "renewal-no-js.css");
    expect(css).toMatch(/\[data-tab-panel\]\s*{\s*display:\s*block\s*!important/);
    expect(css).toMatch(/\[role="tablist"\]\s*{\s*display:\s*none\s*!important/);
  });
});

describe("an auto-saving form never claims a save it did not get", () => {
  // Every branch of /api/account/accreditation answers with a 303 — `?saved=…` on
  // success, `?error=locked` on refusal — and under `redirect: "manual"` both
  // arrive as an opaque response that RESOLVES. Calling both "Saved ✓" would let
  // a member whose session had lapsed watch every field report Saved and lose
  // the lot.
  const page = renewalPage();

  it("checks what the server says before saying Saved", () => {
    expect(page).toContain('if (state === "signed-out")');
    expect(page).toContain('if (state === "locked")');
    // The re-fetch is what answers the question, so it has to report a state.
    expect(page).toMatch(/refreshWizardChrome\(\): Promise<ChromeState>/);
  });

  it("tells an invalid form apart from a saved one, and offers a button either way", () => {
    // The no-JS Save button is hidden at startup; it has to come back on failure
    // or there is nothing on screen to press.
    expect(page).toContain("validationMessage");
    expect(page).toMatch(/const fail = \([\s\S]*?btn\.hidden = false/);
  });

  it("does not make the browser stricter about hours than the service is", () => {
    // clampHours() rounds to one decimal, so 150.25 is a value the service takes.
    // step="0.5" would make the browser refuse it — and because checkValidity() is
    // asked of the FORM, one bad box would discard the five valid ones beside it,
    // silently.
    // Attributes, not prose — a comment about this names step="0.5" too.
    expect(page.match(/<input[^>]*step="0\.5"/g)).toBeNull();
    expect((page.match(/<input[^>]*type="number" step="any"/g) ?? []).length).toBeGreaterThanOrEqual(7);
  });
});

describe("a declaration detail belongs to its Yes", () => {
  // The detail box is hidden by CSS when the answer isn't Yes, and a display:none
  // input still posts its value — so answering Yes, writing the details, then
  // correcting yourself to No would leave that text on a record the submit page
  // promises to hold for five years. Two of the four questions are about
  // criminal offences and disciplinary findings.
  const route = read("src", "pages", "api", "account", "accreditation.ts");

  it("stores a detail only when its own answer is true", () => {
    expect(route).toContain('answer === true ? orNull(form.get(detailKey)) : null');
    for (const k of ["declComplaints", "declDisciplined", "declCriminal", "declSuspended"]) {
      expect(route).toContain(`decl("${k}", "${k}Detail")`);
    }
  });
});

describe("the fitness-to-practise radios can be seen when focused", () => {
  // The input is `peer sr-only` — 1×1 and clip-path: inset(50%) — so nothing of
  // it can be painted, and the visible <span> beside it has to carry the focus
  // style, or a keyboard user cannot tell which of the eight Yes/No buttons they
  // are on, on the questions they sign for. docs/keyboard.md: focus is always
  // visible.
  const page = renewalPage();

  it("gives every sr-only radio's visible proxy a focus ring", () => {
    const spans = page.match(/<span class="inline-block rounded border[^"]*"/g) ?? [];
    // Yes and No, rendered once for all four declarations, and once for the
    // five-year's online-cover question.
    expect(spans.length).toBe(4);
    for (const s of spans) expect(s).toContain("peer-focus-visible:outline");
  });
});

describe("the public-profile editor's only control for an unlisted member", () => {
  // An unlisted member's single call to action has to land on the switch.
  // /account/details#practice has neither the listing switch nor an
  // id="practice" to scroll to, so it would land on "Account details / Change
  // password" with nothing to do.
  const page = read("src", "pages", "account", "profile.astro");
  const details = read("src", "pages", "account", "details.astro");

  it("points at the page that actually has the switch", () => {
    const cta = page.match(/<a href="([^"]+)"[^>]*>\s*List me in Find a therapist/)?.[1];
    expect(cta).toBe("/account");
  });

  it("…and that page is not /account/details, which has neither the switch nor the anchor", () => {
    expect(details).not.toContain('id="practice"');
    expect(details).not.toContain("/api/account/listing");
  });
});

describe("a supervisor request that wasn't emailed doesn't say it was", () => {
  // The request, the single-use token and the link are all minted whether or
  // not the send goes, so the card keys off the send itself (`requestSent`, from
  // confirmation_sent_to), not off a link existing. Every listed supervisor must
  // confirm before the renewal can be submitted, so "Request sent: awaiting the
  // supervisor's reply" over an unsent link would leave the member waiting on a
  // message nobody received. The integration suite (supervisor-link) proves the
  // flag; this pins the page to it.
  //
  // This assertion pins the CONDITION, not the punctuation, but it quotes the
  // string, so it moves with it. If it fails after a copy change, check the
  // ternary is still there before changing the words here.
  const page = renewalPage();
  const view = read("src", "services", "accreditation-view.ts");
  const service = read("src", "services", "accreditation-supervision.ts");

  it("says 'Request sent' only when the request went, and a failed send says so", () => {
    expect(page).toMatch(/s\.requestSent\s*\?\s*"Request sent: awaiting the supervisor's reply"/);
    expect(page).toContain("Couldn't send the request");
    expect(view).toContain("requestSent: s.confirmationToken != null && s.confirmationSentTo != null");
  });

  it("never says email is off: email is live", () => {
    expect(page).not.toMatch(/sending is off|not emailed/i);
    expect(page).not.toContain("isEmailConfigured");
  });

  it("still records the request and mints the link — this is not a feature switch", () => {
    // issueSupervisorConfirmation writes the token unconditionally and only then
    // decides whether to send. Deleting that is what we must NOT do.
    expect(service).toMatch(/\.set\(\{ confirmationToken: token, tokenExpiresAt/);
    expect(service).toMatch(/if \(baseUrl && isEmailConfigured\(\) && row\.supervisorEmail\)/);
  });
});

describe("a password change ends the member's other sessions", () => {
  // The same security event as a reset, and password-reset.ts deletes every
  // session, so the change path does too: somebody who changes their password
  // BECAUSE they think another person is in their account must not leave that
  // person signed in.
  const route = read("src", "pages", "api", "account", "password.ts");
  const auth = read("src", "services", "auth.ts");
  const reset = read("src", "services", "password-reset.ts");

  it("calls it on a successful change, keeping the caller's own session", () => {
    expect(route).toContain("invalidateOtherSessions(locals.actor.id!, cookies.get(SESSION_COOKIE)?.value");
    expect(auth).toContain("export async function invalidateOtherSessions");
    expect(auth).toMatch(/ne\(sessions\.id, keep\)/);
  });

  it("counts only sessions that were still live", () => {
    // Sessions are cleaned lazily, so a member's row carries a tail of expired
    // ones; counting those would turn "two devices" into "22 devices".
    expect(auth).toMatch(/gone\.filter\(\(r\) => r\.expiresAt\.getTime\(\) > now\)\.length/);
  });

  it("…and the reset path it mirrors still ends every session", () => {
    expect(reset).toMatch(/delete\(sessions\)\.where\(eq\(sessions\.memberId/);
  });
});

describe("a locked renewal is a complete record of what was submitted", () => {
  // All six sections, the client hours and the four fitness-to-practise answers
  // included: the locked form is the part the member signs for, on the only
  // copy they have.
  const readOnly = read(RENEWAL_PARTS, "RenewalSummary.astro");

  it("carries all six sections plus the fee", () => {
    for (const h of ["UKCP registration", "Insurance", "Client &amp; supervision hours", "Declarations", "CPD activities", "Supervision", "{title} fee"]) {
      expect(readOnly).toContain(`<h2 class="font-serif text-lede">${h}</h2>`);
    }
  });

  it("prints a declaration's detail only beside a Yes", () => {
    expect(readOnly).toMatch(/view\.declarations\[i\]\?\.answer === true && view\.declarations\[i\]\?\.detail/);
  });
});

describe("the cycle you are still living in", () => {
  // The in-progress cycle is linked from the account card, so ?year= is not the
  // only door. Its start panel must not promise you can "submit when
  // everything's in place", which is the one thing you can't.
  const account = read("src", "pages", "account.astro");
  const page = renewalPage();
  const service = read("src", "services", "accreditation-submit.ts");
  const route = read("src", "pages", "api", "account", "accreditation.ts");

  it("is linked from the account card", () => {
    expect(account).toMatch(/href=\{`\/account\/accreditation\?year=\$\{regRows\[1\]\.year\}`\}/);
  });

  it("disables Submit rather than offering one that will be refused", () => {
    expect(page).toContain("const cycleFinished = isCycleFinished(year, yearRound);");
    expect(page).toMatch(/disabled=\{!allTabsDone \|\| !cycleFinished\}/);
  });

  it("is refused as 'not yet', not as 'you haven't finished filling it in'", () => {
    expect(service).toContain("{ ok: false, notFinished: true, endsOn:");
    expect(route).toContain('error=not-finished');
    expect(page).toContain('errorCode === "not-finished"');
  });

  it("…and a late submission of a FINISHED cycle is still never blocked", () => {
    // The deadline is advisory. There must be no upper bound anywhere near the
    // submit gate — only the "has it ended yet" test.
    expect(service).toMatch(/if \(!isCycleFinished\(sub\.year, sub\.round\)\) return \{ ok: false, notFinished: true/);
    expect(service).not.toMatch(/isCycleFinished\([^)]*\)\s*===\s*false\s*\|\|/);
  });
});

describe("the delete-draft dialog reuses Harbour's pattern", () => {
  // The product has this interaction already — /admin Settings → Export and
  // the erase dialog — as a modal whose destructive button stays DISABLED until
  // the word matches, not a <details> unfolding a box with a server round-trip
  // to say "nothing was deleted, type delete". global.css calls disabled the
  // RESTING state of `.btn-destructive-solid` until the typed word matches.
  const page = renewalPage();
  const css = read("public", "renewal-no-js.css");

  it("is a modal, not a disclosure", () => {
    expect(stripComments(page)).not.toMatch(/<details[^>]*>[\s\S]{0,400}delete-draft/);
    expect(page).toContain("<dialog data-delete-dialog");
    expect(page).toContain("showModal()");
  });

  it("puts .dialog-surface on the form, never on the <dialog>", () => {
    // display:flex is an author rule and beats `dialog:not([open]) {display:none}`,
    // so on the element itself the dialog renders inline for ever.
    expect(page).not.toMatch(/<dialog[^>]*dialog-surface/);
    expect(page).toMatch(/<form[^>]*class="dialog-surface dialog-confirm"/);
  });

  it("gates the destructive button on the typed word", () => {
    expect(page).toContain('const CONFIRM_WORD = "delete";');
    expect(page).toMatch(/delSubmit\.disabled = delConfirm\.value\.trim\(\)\.toLowerCase\(\) !== CONFIRM_WORD/);
    expect(page).toContain("btn btn-destructive-solid");
  });

  it("still works with no JavaScript, where nothing can call showModal()", () => {
    expect(css).toMatch(/dialog\[data-delete-dialog\]\s*{[^}]*display:\s*block/);
    expect(css).toMatch(/\[data-open-delete\]\s*{\s*display:\s*none/);
    // The button must therefore ship ENABLED and be disabled by the script.
    expect(page).toMatch(/<button type="submit" data-delete-submit class="btn btn-destructive-solid">/);
  });
});

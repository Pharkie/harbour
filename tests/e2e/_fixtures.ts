import { expect, test, type Browser } from "@playwright/test";

import { signInAsAdminApi } from "./_auth.js";
import { mailbox } from "../../src/lib/org";

export const FINISHING_EMAIL = mailbox("finishing");

/**
 * Put the finishing student back on the student rate, through the office's own
 * route.
 *
 * 🛑 IDEMPOTENT AND ORDER-PROOF, WHICH IS THE POINT. `renew-annual.spec.ts`
 * answers this fixture's still-training question, and one answer moves them onto
 * the UK rate, where the question is no longer asked at all. The e2e database
 * survives a `bunx playwright test` re-run, so "whatever the last run left" is a
 * precondition rather than an accident: without this, the second run finds a UK
 * member with nothing to answer and the step renders a sentence instead of a
 * form.
 */
export async function putBackOnTheStudentRate(browser: Browser): Promise<void> {
  const ctx = await browser.newContext();
  try {
    const api = ctx.request;
    const origin = new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;
    await signInAsAdminApi(api, origin);

    const found = await api.get(`/api/members?q=${encodeURIComponent(FINISHING_EMAIL)}`);
    expect(found.status(), "finding the finishing-student fixture").toBe(200);
    const rows = ((await found.json()) as { members?: { id: string; email: string }[] }).members ?? [];
    const me = rows.find((m) => m.email === FINISHING_EMAIL);
    expect(me, `the ${FINISHING_EMAIL} fixture must exist — src/db/seed.ts`).toBeTruthy();

    const r = await api.post(`/api/members/${me!.id}/tier`, {
      headers: { origin, "content-type": "application/json" },
      data: { toSlug: "student" },
    });
    // 400 "They're already on that tier" is the ordinary first-run answer, and
    // is exactly as good an outcome as a move.
    expect([200, 400], "putting the fixture back on the student rate").toContain(r.status());
  } finally {
    await ctx.close();
  }
}

/**
 * Set a member's OWN address, through the office's route.
 *
 * 🛑 A MEMBER CANNOT DO THIS TO THEMSELVES, which is why the helper exists and
 * why it lives here rather than in one spec. `/api/account/details` enforces
 * `lib/required-details.ts` — name, email, address, town or city, country, and
 * a postcode in the UK — so a member cannot empty the address the Society
 * writes to, and therefore cannot make themselves unplaceable (everything the
 * rule accepts is placeable by construction).
 *
 * 🛑 AND DRIVING THAT FORM FAILS SILENTLY RATHER THAN LOUDLY. A refusal IS a
 * 303 to `?error=details_required`, so an arrangement asserting
 * `saved=1|error=` or a 303 passes while changing nothing, and the test fails
 * one assertion later, on a member who is still perfectly placeable.
 *
 * The unplaceable record is a MIGRATED one, and the office is who can still
 * honestly produce and meet it — so the fixture is arranged the way the state
 * really arises. The write is asserted by READING THE RECORD BACK: an
 * unasserted repair that changes nothing passes every time.
 */
export async function setMemberHomeAddress(browser: Browser, email: string, fields: Record<string, string>): Promise<void> {
  const ctx = await browser.newContext();
  try {
    const api = ctx.request;
    const origin = new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;
    await signInAsAdminApi(api, origin);

    const found = await api.get(`/api/members?q=${encodeURIComponent(email)}`);
    expect(found.status(), `finding the ${email} fixture`).toBe(200);
    const rows = ((await found.json()) as { members?: { id: string; email: string }[] }).members ?? [];
    const me = rows.find((m) => m.email === email);
    expect(me, `the ${email} fixture must exist — src/db/seed.ts`).toBeTruthy();

    const res = await api.patch(`/api/members/${me!.id}`, { headers: { origin }, data: fields });
    expect(res.ok(), `setting ${email}'s address failed: ${res.status()} ${await res.text()}`).toBe(true);

    const after = await api.get(`/api/members/${me!.id}`);
    expect(after.ok(), `reading ${email} back`).toBe(true);
    const body = (await after.json()) as Record<string, unknown>;
    const member = (body.member ?? body) as Record<string, unknown>;
    for (const [key, want] of Object.entries(fields)) {
      expect(String(member[key] ?? ""), `the office's edit did not take on ${key}`).toBe(want);
    }
  } finally {
    await ctx.close();
  }
}

/** No postcode and no town: `isPlaceable` is false, which is what the directory
 *  invariant's specs are about. The street line and country are left alone —
 *  what makes somebody unfindable is having nowhere to be PLACED, not having no
 *  record at all. */
export async function makeHomeAddressUnplaceable(browser: Browser, email: string): Promise<void> {
  await setMemberHomeAddress(browser, email, { town: "", postcode: "" });
}

/** What the seed's address backfill writes for every login fixture — see the
 *  foot of src/db/seed.ts. */
export const SEEDED_HOME = { address: "14 Hollin Row", town: "London", postcode: "KX4 7HR", country: "United Kingdom" };

/** Put the seeded address back, and prove it took. */
export async function restoreSeededHomeAddress(browser: Browser, email: string): Promise<void> {
  await setMemberHomeAddress(browser, email, { ...SEEDED_HOME });
}

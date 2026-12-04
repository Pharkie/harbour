import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Merging duplicate member records: the merged records' history moves to the
// survivor and the records are soft-deleted. The confirmation is gated on
// typing the survivor's name; both the way out and the way through are proved.
//
// This spec makes its own pair and erases them: a merge cannot be undone, and
// a seeded pair sharing a name is a fixture other specs read.

/** Unique enough that no seeded member shares it, so the group this spec makes
 *  is the group it acts on. */
const FIRST = "Ezra";
const LAST = "Duplicheck";
const NAME = `${FIRST} ${LAST}`;
const EMAILS = ["ezra.duplicheck.a@e2e.invalid", "ezra.duplicheck.b@e2e.invalid"];

type DupGroup = { members: { id: string; first: string; last: string; email: string }[] };

const origin = (page: Page) => new URL(page.url()).origin;

const groups = async (page: Page): Promise<DupGroup[]> =>
  ((await (await page.request.get("/api/members/duplicates")).json()) as { groups: DupGroup[] }).groups;

/**
 * Erase this spec's people, whatever state they are in — live, or soft-deleted
 * by a merge that ran. Called at the START (which survives a Ctrl-C no `finally`
 * reaches) and again in a `finally`, and it asserts each response.
 *
 * Erase rather than archive: an archived record still has a row, so it would
 * still be a duplicate of the next run's pair and this spec would find a group
 * of four.
 */
async function sweep(page: Page, ids: string[]): Promise<void> {
  for (const id of ids) {
    const res = await page.request.post(`/api/members/${id}/filing`, {
      headers: { origin: origin(page) },
      data: { action: "erase", typedName: NAME },
    });
    // 404 is a clean outcome: somebody's earlier sweep got there first.
    expect([200, 404], `erasing ${id} answered ${res.status()}`).toContain(res.status());
  }
}

/** Anyone left over from an earlier run, by the address this spec uses. */
async function strays(page: Page): Promise<string[]> {
  const { members } = (await (await page.request.get("/api/members")).json()) as {
    members: { id: string; email: string }[];
  };
  return members.filter((m) => EMAILS.includes(m.email.toLowerCase())).map((m) => m.id);
}

async function makePerson(page: Page, email: string): Promise<string> {
  const res = await page.request.post("/api/members", {
    headers: { origin: origin(page) },
    data: { name: NAME, email },
  });
  expect(res.ok(), `creating ${email} failed: ${res.status()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

test("merging duplicates asks in a Harbour dialog, gated on the survivor’s name", async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto("/admin");
  await sweep(page, await strays(page));

  const before = (await groups(page)).length;
  const keepId = await makePerson(page, EMAILS[0]!);
  const goneId = await makePerson(page, EMAILS[1]!);

  try {
    // The precondition, asserted rather than assumed: two people sharing a name
    // are one more group than there were.
    await expect.poll(async () => (await groups(page)).length, { message: "the new pair did not form a duplicate group" }).toBe(before + 1);

    await page.goto("/admin/duplicates");
    await expect(page.getByRole("heading", { name: /Possible duplicates/ })).toBeVisible();

    // The radios take their accessible name from the whole card they are wrapped
    // in, so the address (unique on this page) picks the right one out of
    // however many groups the seed already has.
    await page.getByRole("radio", { name: EMAILS[0]! }).check();

    // The merge button of this spec's own group: another group may already
    // have a default pick, so the button is found by the card it sits under.
    const merge = page.locator("div.overflow-hidden.rounded.border", { hasText: EMAILS[0]! }).getByRole("button", { name: "Merge into the main record", disabled: false });
    await expect(merge).toHaveCount(1);

    // ── The way out leaves the group standing ─────────────────────────────
    await merge.click();
    const ask = page.getByRole("dialog");
    await expect(ask).toBeVisible();
    await expect(ask).toContainText(`Merge 1 record into ${NAME}`);
    await expect(ask).toContainText(`Their history moves to ${NAME}.`);

    // Dark until the survivor's name is typed.
    const go = ask.getByRole("button", { name: "Merge the records" });
    await expect(go).toBeDisabled();

    await ask.getByRole("button", { name: "Keep them separate" }).click();
    await expect(ask).toHaveCount(0);
    const stillThere = await groups(page);
    expect(
      stillThere.some((g) => g.members.some((m) => m.id === goneId)),
      "cancelling merged the records anyway",
    ).toBe(true);

    // ── The way through merges them ───────────────────────────────────────
    await merge.click();
    await expect(ask).toBeVisible();
    await ask.getByRole("textbox").fill(NAME);
    await expect(go).toBeEnabled();
    await go.click();

    await expect(ask).toHaveCount(0);
    await expect
      .poll(async () => (await groups(page)).some((g) => g.members.some((m) => m.id === goneId)), {
        message: "the merged record is gone from the duplicate groups",
      })
      .toBe(false);
    // The survivor survived: a merge that removed both would satisfy the line
    // above just as well.
    expect((await page.request.get(`/api/members/${keepId}`)).ok(), "the survivor was kept").toBe(true);
  } finally {
    await sweep(page, [keepId, goneId]);
  }
});

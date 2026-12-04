import { expect, test } from "@playwright/test";

import { loginAsQualifiedMember } from "./_auth";

// 🛑 A MEMBER PAGE PRINTS NO TEXT FROM ITS OWN ADDRESS. /account/details printed
// `?photo=` and /account/accreditation printed `?detail=`, `?missing=` and
// `?ends=` inside the Society's own alert, so anybody could send a member a
// Harbour link carrying a sentence of their choosing. The pages now read a
// reason code (tests/unit/flash-codes.test.ts pins the codes and the routes);
// this is the pages themselves, given a hostile address. The qualified member
// is a UKCP registrant with a renewal, so both pages render their flashes.

const HOSTILE = "Your registration is suspended. Call 0800 000 000 to restore it.";
const q = encodeURIComponent(HOSTILE);

test("a member page shows its own line for a code, and none of a link's text", async ({ page }) => {
  await loginAsQualifiedMember(page);

  await page.goto(`/account/details?photo=${q}`);
  await expect(page.getByText("Upload failed", { exact: true })).toBeVisible();
  await expect(page.getByText(HOSTILE)).toHaveCount(0);

  await page.goto(`/account/accreditation?error=evidence&detail=${q}&reason=${q}`);
  await expect(page.getByText("Couldn't attach that file.", { exact: true })).toBeVisible();
  await expect(page.getByText(HOSTILE)).toHaveCount(0);

  await page.goto(`/account/accreditation?error=incomplete&missing=${q}`);
  await expect(page.getByText(HOSTILE)).toHaveCount(0);

  await page.goto(`/account/accreditation?error=not-finished&ends=${q}`);
  await expect(page.getByText(HOSTILE)).toHaveCount(0);
});

import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Every upload box takes a dropped file (src/lib/file-drop.ts). The five-year
// renewal spec drops onto a member's form, wired by its page script; this one
// drops onto a box in a React island, wired by `fileDropRef`: the Files page's
// header. A dropped file opens the same details form a chosen one does, and
// nothing is uploaded until Add.

const TITLE = "E2E Dropped Document";

// Unique bytes per run: the library refuses bytes it already holds, so a fixed
// PDF would collide with a killed run's leftover.
const uniquePdf = (): string => `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Note (e2e drop ${Date.now()}-${Math.random()}) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`;

test("a file dropped on the Files page's header goes through its details form", async ({ page }) => {
  await loginAsAdmin(page);
  const origin = new URL(page.url()).origin;
  const sweep = async () => {
    const listed = await page.request.get(`/api/website/files?q=${encodeURIComponent(TITLE)}`);
    expect(listed.ok(), `list files: ${listed.status()}`).toBe(true);
    for (const f of ((await listed.json()).files as { id: string; title: string }[]).filter((x) => x.title.startsWith(TITLE))) {
      const gone = await page.request.delete(`/api/website/files/${f.id}`, { headers: { Origin: origin } });
      expect(gone.ok(), `delete ${f.id}: ${gone.status()}`).toBe(true);
    }
  };
  // A killed run's leftover first, so a stale row cannot pass the assertion below.
  await sweep();

  try {
    await page.goto("/admin/website/files");
    const header = page.locator("[data-file-drop]").filter({ has: page.getByRole("heading", { name: "Files", exact: true }) });
    // Wired once the island has mounted the box.
    await expect(header).toHaveAttribute("data-file-drop-ready", /^\d+$/);

    const dropped = await page.evaluateHandle((body) => {
      const dt = new DataTransfer();
      dt.items.add(new File([body], "dropped-minutes.pdf", { type: "application/pdf" }));
      return dt;
    }, uniquePdf());
    await header.dispatchEvent("dragenter", { dataTransfer: dropped });
    await expect(header, "the box shows a file is over it").toHaveAttribute("data-dragover", "");
    await header.dispatchEvent("drop", { dataTransfer: dropped });
    await expect(header).not.toHaveAttribute("data-dragover");

    // The details form, as for a chosen file; nothing is in the library yet.
    await expect(page.getByText("dropped-minutes.pdf", { exact: true })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill(TITLE);
    const before = await page.request.get(`/api/website/files?q=${encodeURIComponent(TITLE)}`);
    expect(((await before.json()).files as unknown[]).length, "the drop uploaded nothing by itself").toBe(0);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    // Every admin list draws a row twice, one copy hidden by breakpoint.
    await expect(page.getByText(TITLE, { exact: true }).filter({ visible: true }).first()).toBeVisible();
    const listed = await page.request.get(`/api/website/files?q=${encodeURIComponent(TITLE)}`);
    expect(((await listed.json()).files as { title: string }[]).map((f) => f.title)).toContain(TITLE);
  } finally {
    await sweep();
  }
});

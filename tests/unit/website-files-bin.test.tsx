// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WebsiteFilesBin, type BinnedFile } from "../../src/admin/WebsiteFilesBin";

// The Files bin asks before a restore opens a members-only file to everyone,
// and reads its list again on opening and after a refusal: what a restore would
// do depends on folders that change while the screen is up.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
});

const file = (over: Partial<BinnedFile>): BinnedFile => ({
  id: "f1", title: "Minutes", folderName: "Committee", contentType: "application/pdf", sizeBytes: 10, deletedAt: "2027-01-02T10:00:00Z", deletedBy: null,
  goesAt: "2027-02-01T10:00:00Z", earlierVersionOf: null, needsFolder: false, opensToEveryone: false, ...over,
});

const posts: { url: string; body: unknown }[] = [];
const reload = vi.fn(async () => {});
const onRestored = vi.fn(async () => {});

async function show(files: BinnedFile[], status = 200) {
  posts.length = 0;
  reload.mockClear();
  onRestored.mockClear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    posts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(status === 200 ? {} : { error: "It was members only" }), { status, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<WebsiteFilesBin files={files} reload={reload} onRestored={onRestored} folders={[]} />));
}

const press = (name: string) =>
  act(async () => {
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === name);
    expect(button, name).toBeDefined();
    button!.click();
  });

describe("the Files bin", () => {
  it("reads the list again when it opens", async () => {
    await show([file({})]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks before a restore that opens a file, and sends the yes", async () => {
    await show([file({ opensToEveryone: true })]);
    await press("Restore");
    expect(document.body.textContent).toContain("Restore Minutes for everyone?");
    expect(posts).toHaveLength(0);
    await press("Restore for everyone");
    expect(posts).toEqual([{ url: "/api/website/bin/f1", body: { openToEveryone: true } }]);
  });

  it("reads the list and the folders again after a refusal", async () => {
    await show([file({})], 400);
    reload.mockClear();
    await press("Restore");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(host!.textContent).toContain("It was members only");
  });
});

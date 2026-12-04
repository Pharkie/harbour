import { describe, expect, it } from "vitest";

import { buildFolderTree, descendantFolderIds, flattenFolderTree, folderPathLabel, subtreeFileCount, wouldCycle } from "../../src/lib/folder-tree.js";

// The tree the admin rail, every picker and the public document list all walk.
// The database stores only parent_id, so everything here has to survive bad
// pointers: the resolution rule is LIFT TO ROOT, never drop — a folder that
// vanishes from every list is unfindable and so is everything in it.

type Row = { id: string; name: string; parentId: string | null; sortOrder: number };
const row = (id: string, name: string, parentId: string | null = null, sortOrder = 0): Row => ({ id, name, parentId, sortOrder });

describe("buildFolderTree", () => {
  it("nests children under parents, sorted by sortOrder then name, with depth and path", () => {
    const rows = [
      row("g", "Governance", null, 0),
      row("a", "Accounts", "g", 1),
      row("m", "Minutes", "g", 0),
      row("y", "2024", "a", 0),
    ];
    const tree = buildFolderTree(rows);
    expect(tree.map((n) => n.name)).toEqual(["Governance"]);
    expect(tree[0]!.children.map((n) => n.name)).toEqual(["Minutes", "Accounts"]);
    const accounts = tree[0]!.children[1]!;
    expect(accounts.depth).toBe(1);
    expect(accounts.children[0]!.path).toEqual(["Governance", "Accounts", "2024"]);
    expect(folderPathLabel(accounts.children[0]!)).toBe("Governance / Accounts / 2024");
  });

  it("ties on sortOrder break on name", () => {
    const tree = buildFolderTree([row("b", "Beta", null, 0), row("a", "Alpha", null, 0)]);
    expect(tree.map((n) => n.name)).toEqual(["Alpha", "Beta"]);
  });

  it("lifts a folder with a dangling or self parent to the root rather than dropping it", () => {
    const tree = buildFolderTree([row("a", "Orphan", "gone"), row("b", "Selfish", "b")]);
    expect(tree.map((n) => n.name).sort()).toEqual(["Orphan", "Selfish"]);
  });

  it("breaks a hand-written cycle instead of hanging or dropping the folders", () => {
    // a → b → a can only come from raw SQL; the service refuses it. Every
    // folder must still appear exactly once.
    const tree = buildFolderTree([row("a", "A", "b"), row("b", "B", "a"), row("c", "C", "a")]);
    const flat = flattenFolderTree(tree);
    expect(flat.map((n) => n.id).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("flattenFolderTree", () => {
  it("returns reading order — each parent directly before its subtree", () => {
    const flat = flattenFolderTree(
      buildFolderTree([row("g", "Governance", null, 0), row("z", "Zebra", null, 1), row("a", "Accounts", "g", 0), row("y", "2024", "a", 0)]),
    );
    expect(flat.map((n) => n.id)).toEqual(["g", "a", "y", "z"]);
  });
});

describe("descendantFolderIds", () => {
  const rows = [row("g", "Governance"), row("a", "Accounts", "g"), row("y", "2024", "a"), row("other", "Other")];

  it("collects the whole subtree and not the folder itself", () => {
    expect([...descendantFolderIds(rows, "g")].sort()).toEqual(["a", "y"]);
    expect(descendantFolderIds(rows, "y").size).toBe(0);
  });
});

describe("wouldCycle", () => {
  const rows = [row("g", "Governance"), row("a", "Accounts", "g"), row("y", "2024", "a")];

  it("refuses self and any descendant, allows anything else including the root", () => {
    expect(wouldCycle(rows, "a", "a")).toBe(true);
    expect(wouldCycle(rows, "g", "y")).toBe(true);
    expect(wouldCycle(rows, "a", null)).toBe(false);
    expect(wouldCycle(rows, "y", "g")).toBe(false);
  });
});

describe("subtreeFileCount", () => {
  // 🛑 The number beside a folder is the answer to "is there anything in here",
  // so it counts what is under it too. Own-files-only reads 0 for a folder whose
  // files all live one level down — the folder somebody most needs to open.
  const counted = (id: string, name: string, parentId: string | null, fileCount: number) => ({
    ...row(id, name, parentId),
    fileCount,
  });

  it("adds every descendant's files to the folder's own", () => {
    const tree = buildFolderTree([
      counted("p", "Policies", null, 7),
      counted("i", "Insurance", "p", 1),
      counted("s", "Safeguarding", "p", 0),
      counted("e", "Employers", "i", 4),
    ]);
    const policies = tree[0]!;
    expect(subtreeFileCount(policies)).toBe(12);
    expect(subtreeFileCount(policies.children[0]!)).toBe(5);
    expect(subtreeFileCount(policies.children[1]!)).toBe(0);
  });

  it("a parent whose files are all in its subfolders does not read as empty", () => {
    const tree = buildFolderTree([counted("g", "Governance", null, 0), counted("a", "Accounts", "g", 5)]);
    expect(tree[0]!.fileCount).toBe(0);
    expect(subtreeFileCount(tree[0]!)).toBe(5);
  });
});

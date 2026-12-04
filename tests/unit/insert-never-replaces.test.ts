// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";

import { EDITOR_EXTENSIONS, escapeNodeSelection } from "../../src/admin/RichText";

/**
 * 🛑 INSERT NEVER REPLACES A PLACED BLOCK.
 *
 * Clicking inside a placed block — its folder picker, any control — can leave
 * ProseMirror holding the NODE as the selection, and `insertContent` writes
 * over whatever is selected. Configuring a document list and then inserting a
 * callout would DELETE the list, silently, so the Insert menu escapes a node
 * selection to a caret after the node before any insert runs.
 *
 * The control case pins the failure mode itself: the same insert WITHOUT the
 * escape really does destroy the node. If TipTap ever changes that behaviour,
 * the control fails and the guard can go.
 */

const POLICIES = "06330e89-4aaa-4ac6-a4e1-c5a40467717d";
const BODY = `<p>before</p><div data-block="documents" data-folder="${POLICIES}"></div><p>after</p>`;
const CALLOUT = { type: "pageCallout", content: [{ type: "paragraph" }] };

/**
 * 🛑 EVERY EDITOR THIS FILE MAKES IS DESTROYED, AND THAT IS NOT TIDINESS.
 *
 * A TipTap editor registers listeners on `document` and schedules its own
 * callbacks. Left alive, it outlives the test file: happy-dom tears the
 * environment down, a callback then runs, and there is no `document` any more.
 * Nothing awaits it, so it surfaces as an UNHANDLED error rather than a failing
 * test — and vitest fails the whole run on that alone, while every assertion in
 * this file passes.
 *
 * That reads exactly like a mystery regression and is not one: a release can
 * go red over a tree byte-identical to a green one.
 *
 * So the editors are owned rather than dropped: minted by the factory, tracked
 * here, torn down after each test whether it passed or threw.
 */
const living: Editor[] = [];

afterEach(() => {
  while (living.length) living.pop()!.destroy();
});

/** A real editor over the real extension list, with the documents list node
 *  SELECTED — the state a click inside its picker leaves behind. */
function editorWithNodeSelected(): Editor {
  const editor = new Editor({ element: document.createElement("div"), extensions: EDITOR_EXTENSIONS, content: BODY });
  living.push(editor);
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "documentsList") at = pos;
  });
  expect(at).toBeGreaterThanOrEqual(0);
  editor.commands.command(({ tr, dispatch }) => {
    if (dispatch) tr.setSelection(NodeSelection.create(tr.doc, at));
    return true;
  });
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  return editor;
}

const has = (editor: Editor, type: string): boolean => {
  let found = false;
  editor.state.doc.descendants((node) => {
    if (node.type.name === type) found = true;
  });
  return found;
};

describe("the Insert menu never replaces a selected block", () => {
  it("escaping the node selection first keeps the block and adds the insert", () => {
    const editor = editorWithNodeSelected();
    escapeNodeSelection(editor);
    editor.chain().insertContent(CALLOUT).run();
    expect(has(editor, "documentsList")).toBe(true);
    expect(has(editor, "pageCallout")).toBe(true);
  });

  it("control: without the escape, the same insert really does destroy the block", () => {
    const editor = editorWithNodeSelected();
    editor.chain().insertContent(CALLOUT).run();
    expect(has(editor, "documentsList")).toBe(false);
  });
});

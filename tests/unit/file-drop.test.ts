// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";

import { enableFileDrops, fileDropRef } from "../../src/lib/file-drop";

// The shared drag-and-drop for upload boxes (src/lib/file-drop.ts): a dropped
// file lands in the box's own input and nothing is sent until its button is.
// happy-dom's DragEvent drops a `dataTransfer` passed to it, and its
// DataTransfer lists a file's MIME type where a browser lists "Files", so the
// event carries one shaped as a browser's. The five-year e2e drops a file in
// Chromium.
describe("enableFileDrops", () => {
  const drag = (type: string, target: EventTarget, files: File[] = []) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: files.length ? ["Files"] : [], files, dropEffect: "none" } });
    target.dispatchEvent(e);
    return e;
  };
  const pdf = (name: string) => new File(["%PDF-1.4"], name, { type: "application/pdf" });

  beforeEach(() => {
    document.body.innerHTML = `
      <form data-file-drop id="box"><span id="label">Upload it</span><input type="file" name="reflectionFile" /><button type="submit">Upload file</button></form>
      <p id="elsewhere">Elsewhere on the page</p>`;
    enableFileDrops();
  });

  it("puts a dropped file into the box's input, as if chosen, and sends nothing", () => {
    const box = document.getElementById("box") as HTMLFormElement;
    const input = box.querySelector("input")!;
    let changed = 0;
    let sent = 0;
    input.addEventListener("change", () => (changed += 1));
    box.addEventListener("submit", () => (sent += 1));
    const e = drag("drop", document.getElementById("label")!, [pdf("Reflection 2026.pdf"), pdf("second.pdf")]);
    expect(e.defaultPrevented).toBe(true);
    expect(Array.from(input.files ?? []).map((f) => f.name)).toEqual(["Reflection 2026.pdf"]);
    expect(changed).toBe(1);
    expect(sent).toBe(0);
  });

  it("marks the box while a file is held over it, across its children, and clears it on leaving", () => {
    const box = document.getElementById("box")!;
    drag("dragenter", box, [pdf("a.pdf")]);
    drag("dragenter", document.getElementById("label")!, [pdf("a.pdf")]);
    drag("dragleave", box);
    expect(box.hasAttribute("data-dragover")).toBe(true);
    drag("dragleave", document.getElementById("label")!);
    expect(box.hasAttribute("data-dragover")).toBe(false);
  });

  it("refuses a file let go elsewhere on the page, so the browser does not open it in place of the form", () => {
    expect(drag("drop", document.getElementById("elsewhere")!, [pdf("a.pdf")]).defaultPrevented).toBe(true);
  });

  it("wires a box once however often it is called", () => {
    enableFileDrops();
    const input = document.querySelector("input")!;
    let changed = 0;
    input.addEventListener("change", () => (changed += 1));
    drag("drop", document.getElementById("box")!, [pdf("a.pdf")]);
    expect(changed).toBe(1);
  });
});

describe("a box inside a box, a busy box, and a React box", () => {
  const drag = (type: string, target: EventTarget, files: File[] = []) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: files.length ? ["Files"] : [], files, dropEffect: "none" } });
    target.dispatchEvent(e);
    return e;
  };
  const file = (name: string) => new File(["x"], name);
  const names = (input: HTMLInputElement) => Array.from(input.files ?? []).map((f) => f.name);

  it("the inner box takes its own drop, and the outer box lets go while a file is over the inner one", () => {
    document.body.innerHTML = `
      <div data-file-drop id="outer"><span id="outer-label">Article PDF</span><input type="file" id="pdf" />
        <div data-file-drop id="inner"><span id="inner-label">Full text</span><input type="file" id="html" /></div>
      </div>`;
    enableFileDrops();
    const outer = document.getElementById("outer")!;
    const inner = document.getElementById("inner")!;
    drag("dragenter", document.getElementById("outer-label")!, [file("a.pdf")]);
    expect(outer.hasAttribute("data-dragover")).toBe(true);
    drag("dragenter", document.getElementById("inner-label")!, [file("a.pdf")]);
    drag("dragleave", document.getElementById("outer-label")!);
    expect(outer.hasAttribute("data-dragover")).toBe(false);
    expect(inner.hasAttribute("data-dragover")).toBe(true);
    drag("drop", document.getElementById("inner-label")!, [file("body.html")]);
    expect(names(document.getElementById("html") as HTMLInputElement)).toEqual(["body.html"]);
    expect(names(document.getElementById("pdf") as HTMLInputElement)).toEqual([]);
    drag("drop", document.getElementById("outer-label")!, [file("article.pdf")]);
    expect(names(document.getElementById("pdf") as HTMLInputElement)).toEqual(["article.pdf"]);
  });

  it("a disabled input (its box busy uploading) takes no drop, and the browser still does not open the file", () => {
    document.body.innerHTML = `<div data-file-drop id="box"><input type="file" disabled /></div>`;
    enableFileDrops();
    const box = document.getElementById("box")!;
    let changed = 0;
    box.querySelector("input")!.addEventListener("change", () => (changed += 1));
    drag("dragenter", box, [file("a.pdf")]);
    expect(box.hasAttribute("data-dragover")).toBe(false);
    expect(drag("drop", box, [file("a.pdf")]).defaultPrevented).toBe(true);
    expect(changed).toBe(0);
  });

  it("takes every file into a multiple input", () => {
    document.body.innerHTML = `<div data-file-drop id="box"><input type="file" multiple /></div>`;
    enableFileDrops();
    drag("drop", document.getElementById("box")!, [file("one.pdf"), file("two.pdf")]);
    expect(names(document.querySelector("input")!)).toEqual(["one.pdf", "two.pdf"]);
  });

  it("fileDropRef wires the box it is handed, and finds an input rendered into it later", () => {
    document.body.innerHTML = `<div data-file-drop id="box"></div>`;
    const box = document.getElementById("box")!;
    fileDropRef(box);
    fileDropRef(null);
    box.innerHTML = `<input type="file" />`;
    let changed = 0;
    box.querySelector("input")!.addEventListener("change", () => (changed += 1));
    drag("drop", box, [file("photo.jpg")]);
    expect(names(box.querySelector("input")!)).toEqual(["photo.jpg"]);
    expect(changed).toBe(1);
  });
});

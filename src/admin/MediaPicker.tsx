import { useId, useRef, useState, type ReactNode } from "react";

import { fileDropRef } from "../lib/file-drop";
import { TypeAhead } from "./TypeAhead";
import { inputCls, lbl } from "./field-styles";

// Choosing a picture or a file for a block. One component for both.
//
// Two clearly separate routes when nothing is chosen — pick an existing one by
// typing (a library of hundreds of files is no <select>), or upload a new one,
// with what can be uploaded and how big stated on the spot — and once
// something IS chosen, the chosen thing is what the block shows, with Change
// and Remove. The upload button never sits next to a result it did not
// produce: beside the name of a file just uploaded, "Upload a file" reads as a
// description of what happened rather than an offer to do it again.

export type PickerItem = {
  id: string;
  label: string;
  sub?: string;
  /**
   * The thumbnail for this row — `<FileThumb size="row">`, built by the caller
   * because only the caller knows what kind of file it is.
   *
   * 🛑 EVERY IMAGE PICKER SHOWS THEM. Filename, dimensions and size alone are a
   * spreadsheet, not a way to choose a photograph, and the Files manager next
   * door draws the same pictures.
   */
  thumb?: ReactNode;
};

export function MediaPicker({
  kind,
  items,
  selectedId,
  preview,
  accept,
  limitText,
  onPick,
  onClear,
  onUpload,
  dropBox = false,
}: {
  /** "image" | "file" — only the words differ. */
  kind: "image" | "file";
  items: PickerItem[];
  selectedId: string;
  /** What to show once something is chosen. NOT `FileThumb`: this is a preview
   *  of the picture at the size and crop the page will use it at, which is a
   *  different job from the 40px square that identifies a row in a list. */
  preview: ReactNode;
  accept: string;
  limitText: string;
  onPick: (id: string) => void;
  onClear: () => void;
  onUpload: (file: File) => Promise<{ id: string; label: string } | null>;
  /** One drop box for a new file, with "Choose from library" beside it that
   *  opens the search, instead of the search above and the upload below. */
  dropBox?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploaded, setUploaded] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [inLibrary, setInLibrary] = useState(false);

  // Change, Remove and Cancel each swap one half of this component for the
  // other, so the button that was pressed stops existing and focus falls to
  // <body>. Each hands focus to the thing that replaces it.
  const focusLater = (find: () => HTMLElement | null | undefined) => requestAnimationFrame(() => find()?.focus());

  const noun = kind === "image" ? "image" : "file";
  const pickerId = useId();
  const chosen = items.find((i) => i.id === selectedId);
  const choosing = !selectedId || changing;

  const doUpload = async (file: File) => {
    setUploading(true);
    setUploaded(null);
    const result = await onUpload(file);
    setUploading(false);
    if (!result) return;
    // The confirmation says WHAT arrived, and the picker closes onto it — the
    // result is the receipt, and the upload button goes away with the form.
    setUploaded(result.label);
    setChanging(false);
    onPick(result.id);
  };

  return (
    <div className="flex flex-col gap-3">
      {selectedId && !changing && (
        <div className="flex items-start gap-3">
          {preview}
          <div className="flex flex-col gap-1">
            {uploaded && (
              <p className="text-ui-xs text-good">
                {kind === "image" ? "Image" : "File"} uploaded: {uploaded}
              </p>
            )}
            <span className="text-ui-sm text-foreground">{chosen?.label ?? "Chosen"}</span>
            {chosen?.sub && <span className="text-ui-xs text-foreground-subtle">{chosen.sub}</span>}
            <span className="mt-1 flex gap-3">
              <button
                ref={changeRef}
                type="button"
                className="text-ui-xs text-primary hover:underline"
                onClick={() => {
                  setChanging(true);
                  focusLater(() => document.getElementById(pickerId));
                }}
              >
                Change
              </button>
              <button
                type="button"
                className="text-ui-xs text-foreground-subtle hover:text-bad"
                onClick={() => {
                  setUploaded(null);
                  onClear();
                  focusLater(() => document.getElementById(pickerId));
                }}
              >
                Remove
              </button>
            </span>
          </div>
        </div>
      )}

      {choosing && dropBox && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-stretch gap-3">
            <div data-file-drop ref={fileDropRef} className="file-drop flex min-w-0 flex-1 basis-64 flex-wrap items-center gap-3 p-2.5">
              <input
                ref={fileRef}
                type="file"
                accept={accept}
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) await doUpload(f);
                }}
              />
              <button type="button" className="btn btn-ghost" disabled={uploading} onClick={() => fileRef.current?.click()}>
                {uploading ? "Uploading…" : `Upload new ${noun}`}
              </button>
              <span className="text-ui-xs text-foreground-subtle">{limitText}</span>
            </div>
            <button type="button" className="btn btn-ghost" aria-expanded={inLibrary} onClick={() => setInLibrary((o) => !o)}>
              Choose from library
            </button>
          </div>
          {inLibrary && (
            <TypeAhead
              id={pickerId}
              items={items.map((i) => ({ id: i.id, label: i.label, sub: i.sub ?? null, thumb: i.thumb }))}
              onPick={(item) => {
                setUploaded(null);
                setChanging(false);
                setInLibrary(false);
                onPick(item.id);
              }}
              placeholder={`Search the ${noun === "image" ? "image" : "document"} library…`}
              ariaLabel={`Choose an existing ${noun}`}
              inputClassName={inputCls}
              minChars={1}
              suggestOnEmpty={8}
            />
          )}
          {selectedId && changing && (
            <button
              type="button"
              className="self-start text-ui-xs text-foreground-subtle hover:text-foreground"
              onClick={() => {
                setChanging(false);
                setInLibrary(false);
                focusLater(() => changeRef.current);
              }}
            >
              Keep the current {noun}
            </button>
          )}
        </div>
      )}

      {choosing && !dropBox && (
        <div className="flex flex-col gap-3 rounded border border-border bg-recessed p-3">
          {/* Not a <label>: TypeAhead labels its own input via `ariaLabel`. */}
          <div className="flex flex-col gap-1">
            <span className={lbl}>Use an existing {noun}</span>
            <TypeAhead
              id={pickerId}
              items={items.map((i) => ({ id: i.id, label: i.label, sub: i.sub ?? null, thumb: i.thumb }))}
              onPick={(item) => {
                setUploaded(null);
                setChanging(false);
                onPick(item.id);
              }}
              placeholder={`Search the ${noun === "image" ? "image" : "document"} library…`}
              ariaLabel={`Choose an existing ${noun}`}
              inputClassName={inputCls}
              minChars={1}
              suggestOnEmpty={8}
            />
          </div>

          <p className="text-center text-ui-xs uppercase tracking-[0.1em] text-foreground-subtle">or</p>

          <div data-file-drop ref={fileDropRef} className="file-drop flex flex-wrap items-center gap-3 p-2.5">
            <input
              ref={fileRef}
              type="file"
              accept={accept}
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) await doUpload(f);
              }}
            />
            <button type="button" className="btn btn-ghost" disabled={uploading} onClick={() => fileRef.current?.click()}>
              {uploading ? "Uploading…" : `Upload new ${noun}`}
            </button>
            {/* Stated where the choice is made, not discovered by being refused. */}
            <span className="text-ui-xs text-foreground-subtle">{limitText}</span>
          </div>

          {selectedId && changing && (
            <button
              type="button"
              className="self-start text-ui-xs text-foreground-subtle hover:text-foreground"
              onClick={() => {
                setChanging(false);
                focusLater(() => changeRef.current);
              }}
            >
              Cancel
            </button>
          )}
        </div>
      )}
    </div>
  );
}

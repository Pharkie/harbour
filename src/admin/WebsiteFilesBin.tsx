import { useCallback, useEffect, useState } from "react";

import { Dialog } from "./Dialog";
import { Status } from "./Status";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import { shortDate } from "../lib/format";

// THE FILES SCREEN'S BIN (services/site-file-bin.ts): a deleted file waits
// here, and Restore puts it back with the same id, so every link to it works
// again. A replace puts the bytes it took off a file here too, as an earlier
// version, and Restore puts them back on the file. Each row says when it goes
// for good. Deleting from here, one file or the lot, is permanent, so each
// asks first. A members-only file whose folder has gone asks where it goes, and
// a restore that would open one to everyone asks before it does.

export type BinnedFile = {
  id: string;
  title: string;
  folderName: string | null;
  contentType: string;
  sizeBytes: number;
  deletedAt: string;
  deletedBy: string | null;
  goesAt: string;
  earlierVersionOf: string | null;
  needsFolder: boolean;
  opensToEveryone: boolean;
};

/** The bin's count for the folder rail, kept fresh after every change here. */
export function useBin(enabled: boolean) {
  const [files, setFiles] = useState<BinnedFile[] | null>(null);
  const reload = useCallback(async () => {
    if (!enabled) return;
    const r = await api<{ files: BinnedFile[] }>("GET", "/api/website/bin");
    setFiles(r.files);
  }, [enabled]);
  useEffect(() => {
    void reload().catch(() => setFiles([]));
  }, [reload]);
  return { files, reload };
}

export function WebsiteFilesBin({
  files,
  reload,
  onRestored,
  folders,
}: {
  files: BinnedFile[] | null;
  reload: () => Promise<void>;
  onRestored: () => Promise<void>;
  /** Where a members-only file whose folder has gone can go. */
  folders: { id: string; label: string; membersOnly: boolean }[];
}) {
  const [error, setError] = useState<string | null>(null);
  const [purging, setPurging] = useState<BinnedFile | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [placing, setPlacing] = useState<BinnedFile | null>(null);
  const [into, setInto] = useState("");
  const [opening, setOpening] = useState<BinnedFile | null>(null);
  const opensIt = folders.some((f) => f.id === into && !f.membersOnly);
  const count = files?.length ?? 0;
  // Whether a restore would open a file depends on its folder as it is now, and
  // that can change while the screen is up: read the list again on opening.
  useEffect(() => {
    void reload().catch(() => {});
  }, [reload]);
  const restore = (f: BinnedFile, body?: { into?: string; openToEveryone?: boolean }) => act(() => api("POST", `/api/website/bin/${f.id}`, body), onRestored);

  const act = async (fn: () => Promise<unknown>, after?: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      await reload();
      if (after) await after();
    } catch (e) {
      setError((e as Error).message);
      // Refused because the list is out of date: read it again, so the next
      // press asks what it has to; the folders too, so one opened meanwhile
      // isn't shown as members only.
      await reload().catch(() => {});
      await onRestored().catch(() => {});
    }
  };

  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border px-7 py-2">
        <span className="px-1 font-medium">Bin</span>
        {!!files?.length && (
          <button type="button" className="btn btn-ghost" onClick={() => setEmptying(true)}>
            Empty bin
          </button>
        )}
      </div>
      <div className="px-7 py-6">
        <Status message={error} className="text-ui-sm text-bad" />
        {files === null && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
        {files?.length === 0 && <p className="text-ui-sm text-foreground-subtle">The bin is empty.</p>}
        {!!files?.length && (
          <ul className="divide-y divide-border border-y border-border text-ui-sm">
            {files.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="break-words font-medium">{f.title}</div>
                  <div className="text-ui-xs text-foreground-subtle">
                    {[
                      f.earlierVersionOf ? `Earlier version of ${f.earlierVersionOf}` : f.folderName ? `Was in ${f.folderName}` : "Was unfiled",
                      `${f.earlierVersionOf ? "replaced" : "deleted"} ${shortDate(new Date(f.deletedAt))}${f.deletedBy ? ` by ${f.deletedBy}` : ""}`,
                      `goes for good ${shortDate(new Date(f.goesAt))}`,
                    ].join(" · ")}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      if (f.opensToEveryone) return setOpening(f);
                      if (!f.needsFolder) return void restore(f);
                      setInto("");
                      setPlacing(f);
                    }}
                  >
                    Restore
                  </button>
                  <button type="button" className="btn btn-ghost text-bad" onClick={() => setPurging(f)}>
                    Delete for good
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={!!purging}
        onClose={() => setPurging(null)}
        title={purging ? `Delete ${purging.title} for good?` : ""}
        consequence="It can't be restored after this."
        actions={
          <>
            <button
              type="button"
              className="btn btn-destructive-solid"
              onClick={() => {
                const f = purging;
                setPurging(null);
                if (f) void act(() => api("DELETE", `/api/website/bin/${f.id}`));
              }}
            >
              Delete for good
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setPurging(null)}>
              Keep it
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      <Dialog
        open={emptying}
        onClose={() => setEmptying(false)}
        title="Empty the bin?"
        consequence={`${count === 1 ? "The file in it is" : `The ${count} files in it are`} deleted for good, and can't be restored.`}
        actions={
          <>
            <button
              type="button"
              className="btn btn-destructive-solid"
              onClick={() => {
                setEmptying(false);
                void act(() => api("DELETE", "/api/website/bin"));
              }}
            >
              Empty bin
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setEmptying(false)}>
              {count === 1 ? "Keep it" : "Keep them"}
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      <Dialog
        open={!!opening}
        onClose={() => setOpening(null)}
        title={opening ? `Restore ${opening.title} for everyone?` : ""}
        consequence="It was members only. Where it goes now, anyone can open it."
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const f = opening;
                setOpening(null);
                if (f) void restore(f, { openToEveryone: true });
              }}
            >
              Restore for everyone
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setOpening(null)}>
              Keep it in the bin
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      <Dialog
        open={!!placing}
        onClose={() => setPlacing(null)}
        title={placing ? `Restore ${placing.title}` : ""}
        consequence={opensIt ? "Its members-only folder has gone. In this folder anyone can open it." : "Its members-only folder has gone. Choose a folder for it."}
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!into}
              onClick={() => {
                const f = placing;
                setPlacing(null);
                if (f) void restore(f, { into, openToEveryone: opensIt });
              }}
            >
              {opensIt ? "Restore for everyone" : "Restore"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setPlacing(null)}>
              Cancel
            </button>
          </>
        }
      >
        <label className="flex flex-col gap-1">
          <span className={lbl}>Folder</span>
          <select className={inputCls} value={into} onChange={(e) => setInto(e.target.value)}>
            <option value="">Choose a folder</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
      </Dialog>
    </>
  );
}

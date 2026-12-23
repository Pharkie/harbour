import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { circularOnly, roleCan } from "../lib/capabilities";
import { useBin, WebsiteFilesBin } from "./WebsiteFilesBin";
import { Dialog } from "./Dialog";
import { MeContext } from "./me-context";
import { ListSearchBar } from "./ListSearchBar";
import { Status } from "./Status";
import { FacetGroup, FacetHeader, ListLayout, toggleIn } from "./ListLayout";
import { WebsiteSidebar } from "./WebsiteNav";
import { TypeAhead } from "./TypeAhead";
import { api } from "./apiFetch";
import { folderPathById, folderPickerItems, folderSubtreeIds } from "./folder-items";
import { useSaveFlash } from "./SaveButton";
import { FileThumb, FolderThumb } from "./FileThumb";
import { StackedCards } from "./StackedCard";
import { Folder, FolderOpen, Trash } from "./icons";
import { inputCls, lbl } from "./field-styles";
import { buildFolderTree, flattenFolderTree, subtreeFileCount, type FolderNode } from "../lib/folder-tree";
import { fileDropRef } from "../lib/file-drop";
import { joinAnd } from "../lib/format";
import {
  FILE_ACCEPT,
  FILE_KINDS,
  FILE_LIMIT_TEXT,
  fileKindLabel,
  FILE_SORTS,
  FILE_SORT_LABELS,
  fileSize,
  isPictureType,
  matchesFileQuery,
  sortFiles,
  type FileKind,
  type FileSort,
  type SiteFileRow,
  type SiteFolderRow,
} from "../lib/site-files";

/**
 * A name that is TEXT until you click it, so the library reads as a list to
 * scan rather than a form to fill in.
 *
 * Committed on blur and on Enter, abandoned on Escape. It is a real <button>
 * rather than a click handler on a span: renaming has to be reachable from the
 * keyboard, and a button is the element that already is.
 */
function RenameOnClick({
  value,
  onRename,
  className = "",
  // The cell's own text: size, family, colour, and whether it truncates.
  //
  // 🛑 A SEPARATE PROP, NOT SOMETHING `className` COULD OVERRIDE. The phone card
  // wants the §91 title — serif, `text-body`, and WRAPPING, because a card title
  // is the row's identity and "CEC Supervision Standards of …" is not one.
  // Appending those to the string below would not reliably win: two font-size
  // utilities (and `truncate` against `whitespace-normal`) have the same
  // specificity, so which applies is decided by their order in the generated
  // STYLESHEET, not by their order in the class attribute. Anything the card
  // must REPLACE rather than add to comes through here.
  textCls = "truncate text-ui-sm text-foreground",
}: {
  value: string;
  onRename: (next: string) => void;
  className?: string;
  textCls?: string;
}) {
  const [editing, setEditing] = useState(false);
  const commit = (next: string) => {
    setEditing(false);
    if (next.trim() && next !== value) onRename(next.trim());
  };
  if (!editing) {
    return (
      <button
        type="button"
        className={`min-h-11 w-full rounded px-1 py-0.5 text-left pointer-fine:min-h-6 ${textCls} hover:bg-hover ${className}`}
        aria-label={`Rename ${value}`}
        onClick={() => setEditing(true)}
      >
        {value}
      </button>
    );
  }
  return (
    <input
      // Focused from an effect rather than `autoFocus`, which jsx-a11y bans for
      // good reason: a box that steals focus on PAGE LOAD is disorienting. This
      // one appears because the reader just clicked it, so not focusing it would
      // mean clicking twice to type — the rule's concern and this case point
      // opposite ways, and a ref satisfies both. Selecting the text makes
      // replacing a name one keystroke, which is the common rename.
      ref={(el) => {
        el?.focus();
        el?.select();
      }}
      className={`${inputCls} w-full`}
      defaultValue={value}
      aria-label={`Name of ${value}`}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        }
        // Escape abandons: the box was opened by a click, and a click that
        // cannot be taken back is a trap on a list you are only scanning.
        if (e.key === "Escape") {
          e.preventDefault();
          setEditing(false);
        }
      }}
    />
  );
}

// Website → Files. ONE library: the Society's policies, member forms, annual
// accounts and every picture on its pages, in folders it owns — folders that
// NEST, because the library is built for the 850-file year, not the 25-file
// week, and one level of subfolders just recreates the pile one level down.
//
// So this is a file manager: a folder tree in the rail, search, a type filter,
// sorting, a thumbnail where there is a picture to show, and every folder act —
// create, rename, move, reorder, delete — done here, in the view where the
// folders are. One interface, with no separate Folders page.
//
// What it adds that Finder cannot is the one thing that makes deleting safe —
// WHERE EACH FILE IS USED, on the row, with the unused ones flagged.

export type SiteFile = SiteFileRow;

const EMPTY_FILTERS = { kinds: [] as FileKind[], used: [] as ("used" | "unused")[] };
type Filters = typeof EMPTY_FILTERS;

/** The tree's id for "in no folder at all". Not a uuid, so it can't collide
 *  with one. */
const UNFILED = "unfiled";

/** The tree's id for the bin (WebsiteFilesBin.tsx): a place, not a folder. */
const BIN = "bin";

/** Where the list is looking: everything, one folder's own files, or the
 *  unfiled pile. Navigation, not a facet — one place at a time, like Finder.
 *  The screen has to SAY so or the tree reads as filters: a breadcrumb,
 *  subfolder rows you click into, and a rail that is drawn as a tree. */
type FolderSel = string | null;

/** One predicate for the rows AND for the facet counts, so a count can never
 *  promise a row the list then hides. */
const matches = (file: SiteFile, sel: FolderSel, filters: Filters, query: string): boolean =>
  matchesFileQuery(file, query) &&
  (sel === null ? true : sel === UNFILED ? file.folderId === null : file.folderId === sel) &&
  (!filters.kinds.length || filters.kinds.includes(file.kind)) &&
  (!filters.used.length || filters.used.includes(file.usedOn.length ? "used" : "unused"));

/** The library, plus an upload. Shared with the page editor's pickers so a file
 *  can be added from the page it belongs on, without a detour. */
export function useFiles(kinds?: FileKind[]) {
  const [files, setFiles] = useState<SiteFile[] | null>(null);
  const [folders, setFolders] = useState<SiteFolderRow[]>([]);
  // The pages whose Document list shows each file, and names each folder,
  // keyed by id: what the two delete confirmations name.
  const [fileLists, setFileLists] = useState<Record<string, string[]>>({});
  const [folderLists, setFolderLists] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);

  // A PRIMITIVE for the dependency, not the array: `useFiles(["image"])` builds
  // a fresh array on every render, and an effect keyed on it never stops
  // firing.
  const kindKey = kinds?.join(",") ?? "";
  const reload = useCallback(async () => {
    const q = kindKey ? `?${kindKey.split(",").map((k) => `kind=${k}`).join("&")}` : "";
    try {
      const [f, d] = await Promise.all([
        api<{ files: SiteFile[]; listedOn: Record<string, string[]> }>("GET", `/api/website/files${q}`),
        api<{ folders: SiteFolderRow[]; listedOn: Record<string, string[]> }>("GET", "/api/website/folders"),
      ]);
      setFiles(f.files);
      setFileLists(f.listedOn);
      setFolders(d.folders);
      setFolderLists(d.listedOn);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [kindKey]);
  useEffect(() => void reload(), [reload]);

  const upload = async (file: File, fields: { title?: string; folderId?: string; alt?: string; year?: string } = {}): Promise<SiteFile | null> => {
    setError(null);
    const body = new FormData();
    body.append("file", file);
    if (fields.title) body.append("title", fields.title);
    if (fields.folderId) body.append("folderId", fields.folderId);
    if (fields.alt) body.append("alt", fields.alt);
    if (fields.year) body.append("year", fields.year);
    const r = await fetch("/api/website/files", { method: "POST", body });
    const data: unknown = await r.json().catch(() => ({}));
    if (!r.ok) {
      setError(typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${r.status}`);
      return null;
    }
    await reload();
    return data as SiteFile;
  };

  return { files, folders, fileLists, folderLists, error, setError, reload, upload };
}

/**
 * A file's folder: TEXT until you click it, exactly like a name (RenameOnClick
 * above, same reasoning). The click opens the shared folder TypeAhead; picking
 * moves the file, and Escape or clicking away writes NOTHING — the trap this
 * shape avoids is a × that unfiles a document the moment somebody grazes it.
 * Unfiling is a deliberate pick of the "Unfiled" row instead.
 */
function FolderCell({
  value,
  ariaLabel,
  items,
  onPick,
  className = "",
  // Replaced rather than appended, for the reason spelled out on RenameOnClick:
  // the phone card renders this cell as the §91 KICKER — mono, uppercase,
  // subtle — and a font-size utility appended to a `className` would not
  // reliably beat the one already in the string.
  textCls = "truncate text-ui-sm text-foreground",
  fixed = false,
}: {
  fixed?: boolean;
  value: string;
  ariaLabel: string;
  items: { id: string; label: string }[];
  onPick: (id: string | null) => void;
  className?: string;
  textCls?: string;
}) {
  const [editing, setEditing] = useState(false);
  // A role that never files (the Circular editor) sees the folder, not a control.
  if (fixed) return <span className={`block px-1 py-0.5 ${textCls} ${className}`}>{value}</span>;
  if (!editing) {
    return (
      <button
        type="button"
        className={`min-h-11 w-full rounded px-1 py-0.5 text-left pointer-fine:min-h-6 ${textCls} hover:bg-hover ${className}`}
        aria-label={ariaLabel}
        title={value || undefined}
        onClick={() => setEditing(true)}
      >
        {value || <span className="text-foreground-subtle">Unfiled</span>}
      </button>
    );
  }
  return (
    // Not itself interactive — the TypeAhead inside is. The two handlers only
    // close the cell (Escape, or focus leaving it), which is bookkeeping for
    // the real controls, so the a11y rule's concern does not apply here.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setEditing(false);
      }}
    >
      <TypeAhead
        items={[{ id: "", label: "Unfiled" }, ...items]}
        clearOnPick
        onPick={(it) => {
          setEditing(false);
          onPick(it.id || null);
        }}
        placeholder="Folder…"
        ariaLabel={ariaLabel}
        inputClassName={`${inputCls} w-full`}
        minChars={1}
        suggestOnEmpty={8}
        focusOnMount
      />
    </div>
  );
}

/** "No page" / "1 page" / "6 pages". Shared, because the table row and the
 *  phone card ask the same question and must not answer it in two wordings. */
const usedOnLabel = (n: number): string => (n === 0 ? "No page" : n === 1 ? "1 page" : `${n} pages`);

/**
 * The cover a document shows in a list — a picture already in the library,
 * chosen. Only the newsletter's back issues use one today.
 *
 * A picker, not an upload: the cover is chosen from what the library already
 * holds, so replacing one is the two moves the office already knows — upload a
 * picture, then point the issue at it — and no new cover-management screen has
 * to exist. Pictures cannot themselves have a cover, so the caller only renders
 * this for documents.
 */
function CoverPicker({ file, pictures, onPatch }: { file: SiteFile; pictures: SiteFile[]; onPatch: (body: Record<string, unknown>) => void }) {
  return (
    <label className="flex min-w-0 flex-1 basis-72 flex-col gap-1">
      <span className={lbl}>Cover</span>
      <div className="flex min-w-0 items-center gap-2">
        {/* The picture itself, because a title is not a cover. Fixed height with
            an auto width so the four page-photograph shapes in this library do
            not each resize the row. */}
        {file.cover ? (
          <img src={file.cover.url} alt="" className="h-11 w-auto shrink-0 rounded-sm border border-border object-contain" />
        ) : null}
        {/* 🛑 IT GROWS, rather than sitting at a fixed width. The covers are
            titled like "<Newsletter> April 2012 cover", and a fixed width
            truncates that to where April 2012 and April 2020 look the same, in
            the one control whose entire job is choosing between them. */}
        <select
          className={`${inputCls} min-w-0 flex-1`}
          value={file.cover?.id ?? ""}
          aria-label={`Cover of ${file.title}`}
          onChange={(e) => onPatch({ coverFileId: e.target.value || null })}
        >
          <option value="">No cover</option>
          {pictures.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
      </div>
    </label>
  );
}

/** Put a corrected file in the place of this one: same name, cover, folder and pages. */
function ReplaceFile({ file, onReplace }: { file: SiteFile; onReplace: (next: File) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div data-file-drop ref={fileDropRef}>
      <input
        ref={ref}
        type="file"
        hidden
        accept={file.kind === "image" ? "image/jpeg,image/png" : file.contentType}
        aria-label={`Replacement for ${file.title}`}
        onChange={(e) => {
          const next = e.target.files?.[0];
          e.target.value = "";
          if (next) onReplace(next);
        }}
      />
      <button type="button" className="btn btn-ghost" onClick={() => ref.current?.click()}>
        Replace file
      </button>
    </div>
  );
}

/**
 * What the "n pages" disclosure opens: where the file is used, and the one
 * field that file has — a description for a picture, a year for a document.
 *
 * 🛑 ONE COMPONENT FOR BOTH LAYOUTS, and it has to stay that way: the phone
 * card and the table's expanded row both render it, because two copies of
 * the same controls drift until two boxes with the same label save to
 * different places. Adding a control? Add it here once.
 */
function FileDetail({
  file,
  pictures,
  onPatch,
  onReplace,
  onEnter,
}: {
  file: SiteFile;
  pictures: SiteFile[];
  onPatch: (body: Record<string, unknown>) => void;
  onReplace: (next: File) => void;
  onEnter: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-6">
      {/* Used-on does NOT grow: it holds a short list of slugs, and the boxes
          beside it hold typing. Giving all three `flex-1` split the row evenly
          and squeezed the Description box for no gain — the space belongs to
          whichever control someone is going to type into. */}
      <div className="min-w-0 basis-64">
        <span className={lbl}>Used on</span>
        {file.usedOn.length ? (
          <ul className="mt-1 flex flex-col gap-0.5">
            {file.usedOn.map((slug) => (
              <li key={slug}>
                <a href={slug} target="_blank" rel="noreferrer" className="text-ui-xs text-primary hover:underline">
                  {slug}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-ui-xs text-foreground-subtle">Nothing links to this file.</p>
        )}
      </div>
      {file.kind === "image" ? (
        <label className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
          <span className={lbl}>Description (for screen readers)</span>
          <input
            className={inputCls}
            defaultValue={file.alt ?? ""}
            // Named per file, like the Year box: two open rows otherwise offer
            // two boxes with the same name and no way to tell them apart.
            aria-label={`Description of ${file.title}`}
            onBlur={(e) => e.target.value !== (file.alt ?? "") && onPatch({ alt: e.target.value })}
            onKeyDown={onEnter}
          />
        </label>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            <span className={lbl}>Year</span>
            <input
              className={`${inputCls} w-24`}
              defaultValue={file.year ?? ""}
              aria-label={`Year of ${file.title}`}
              onBlur={(e) => {
                const next = e.target.value.trim() ? Number(e.target.value) : null;
                if (next !== file.year && (next === null || Number.isFinite(next))) onPatch({ year: next });
              }}
              onKeyDown={onEnter}
            />
          </label>
          <CoverPicker file={file} pictures={pictures} onPatch={onPatch} />
        </>
      )}
      <ReplaceFile file={file} onReplace={onReplace} />
    </div>
  );
}

/**
 * The folder tree in the rail. One place is selected at a time; a folder with
 * subfolders gets a disclosure. Every control is a real <button>, so the whole
 * tree works from the keyboard with no machinery beyond the tab order.
 *
 * 🛑 IT HAS TO BE DRAWN AS A TREE, not as a fourth facet group, or it reads as
 * a filter whatever the code does. So: a folder on every row (a facet has a
 * checkbox, a tree has an icon), the folder you are in drawn OPEN, list-sized
 * text rather than facet-sized, and the whole block above the "Filter" rule
 * rather than inside it. It renders in ListLayout's `tools` slot for the same
 * reason — tools are "not filters", they stay put on a phone while the facets
 * fold away, and navigation you cannot see is navigation you have not got.
 *
 * Rows sit on the rail's recessed wash, so they hover UP to the surface —
 * `--bg-hover` on recessed measures 1.07:1 and reads as nothing (§69).
 */
function FolderTree({
  tree,
  sel,
  onSelect,
  expanded,
  onToggle,
  allCount,
  unfiledCount,
  binCount,
}: {
  tree: FolderNode<SiteFolderRow>[];
  sel: FolderSel;
  onSelect: (sel: FolderSel) => void;
  expanded: string[];
  onToggle: (id: string) => void;
  allCount: number;
  unfiledCount: number;
  /** Null for a role that has no bin (Website at Edit has it). */
  binCount: number | null;
}) {
  const row = (selected: boolean, label: string, count: number, onClick: () => void, depth: number, disclosure?: { open: boolean; name: string; toggle: () => void }, icon?: React.ReactNode) => (
    <div className="flex items-center" style={{ paddingLeft: `${depth * 14}px` }}>
      {/* 🛑 44px WITH A FINGER, COMPACT WITH A MOUSE (§61). On a phone the
          tree IS how you move between folders, so its rows are the
          most-tapped controls on the screen. `pointer-fine:min-h-0` because a
          rail of 44px rows on a laptop would push the folders below the fold. */}
      {disclosure ? (
        <button
          type="button"
          aria-expanded={disclosure.open}
          aria-label={`${disclosure.open ? "Collapse" : "Expand"} ${disclosure.name}`}
          onClick={disclosure.toggle}
          className="min-h-11 w-4 shrink-0 text-foreground-subtle hover:text-foreground pointer-fine:min-h-0"
        >
          <span aria-hidden="true">{disclosure.open ? "▾" : "▸"}</span>
        </button>
      ) : (
        <span className="w-4 shrink-0" />
      )}
      <button
        type="button"
        aria-current={selected || undefined}
        onClick={onClick}
        className={`flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-surface pointer-fine:min-h-0 ${selected ? "bg-surface font-medium" : ""}`}
      >
        <span className="text-foreground-subtle">{icon ?? (selected ? <FolderOpen /> : <Folder />)}</span>
        <span className="min-w-0 flex-1 break-words leading-snug">{label}</span>
        <span className="mono text-ui-xs text-foreground-subtle">{count}</span>
      </button>
    </div>
  );

  const renderNodes = (nodes: FolderNode<SiteFolderRow>[]): React.ReactNode =>
    nodes.map((n) => (
      <Fragment key={n.id}>
        {row(
          sel === n.id,
          n.name,
          // Everything under it, not its own files — see subtreeFileCount. The
          // folder rows in the list count the same way, so the rail and the list
          // never disagree about how much is in a folder.
          subtreeFileCount(n),
          () => onSelect(n.id),
          n.depth,
          n.children.length ? { open: expanded.includes(n.id), name: n.name, toggle: () => onToggle(n.id) } : undefined,
        )}
        {n.children.length > 0 && expanded.includes(n.id) && renderNodes(n.children)}
      </Fragment>
    ));

  return (
    <nav aria-label="Folders">
      <div className="kicker mb-1.5">Folders</div>
      <div className="flex flex-col gap-0.5 text-ui-sm">
        {row(sel === null, "All files", allCount, () => onSelect(null), 0)}
        {renderNodes(tree)}
        {unfiledCount > 0 && row(sel === UNFILED, "Unfiled", unfiledCount, () => onSelect(UNFILED), 0)}
        {binCount !== null && row(sel === BIN, "Bin", binCount, () => onSelect(BIN), 0, undefined, <Trash />)}
      </div>
    </nav>
  );
}

/**
 * WHERE THE LIST IS LOOKING, above the list, one level per crumb and every
 * level but the last a way back to it: a folder is a PLACE you are inside
 * of, and a name in plain text gives no way up.
 *
 * While a search is running the trail reads `All files / "insurance"`, because
 * that is the truth: search is the one thing this library does that Finder
 * cannot, it looks everywhere, and it would be a lie to draw you still standing
 * in the folder you started in.
 */
function Breadcrumb({
  ancestors,
  onSelect,
  query,
  sel,
  current,
}: {
  /** Root-first, the selected folder excluded. */
  ancestors: FolderNode<SiteFolderRow>[];
  onSelect: (sel: FolderSel) => void;
  query: string;
  sel: FolderSel;
  /** The last crumb — the folder's name, renameable in place. */
  current: React.ReactNode;
}) {
  const sep = (
    <span aria-hidden="true" className="text-foreground-subtle">
      /
    </span>
  );
  const crumb = (label: string, go: () => void) => (
    <button type="button" onClick={go} className="truncate rounded px-1 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground">
      {label}
    </button>
  );
  const here = (label: string) => <span className="truncate px-1 font-medium">{label}</span>;
  const atRoot = query.trim() !== "" || sel === null;
  return (
    <nav aria-label="Location" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5 text-ui-sm">
      {atRoot ? here("All files") : crumb("All files", () => onSelect(null))}
      {query.trim() !== "" ? (
        <>
          {sep}
          {here(`“${query.trim()}”`)}
        </>
      ) : sel === UNFILED ? (
        <>
          {sep}
          {here("Unfiled")}
        </>
      ) : (
        <>
          {ancestors.map((a) => (
            <Fragment key={a.id}>
              {sep}
              {crumb(a.name, () => onSelect(a.id))}
            </Fragment>
          ))}
          {sel !== null && sep}
          {current}
        </>
      )}
    </nav>
  );
}

export function WebsiteFiles() {
  const { files, folders, fileLists, folderLists, error, setError, reload, upload } = useFiles();
  const fileRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [f, setF] = useState<Filters>(EMPTY_FILTERS);
  const [sel, setSel] = useState<FolderSel>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [sort, setSort] = useState<FileSort>("name");
  const [open, setOpen] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);

  const [pending, setPending] = useState<File | null>(null);
  const [form, setForm] = useState({ title: "", folderId: "", year: "", alt: "" });
  const [formKey, setFormKey] = useState(0);
  const [busy, setBusy] = useState(false);

  const tree = useMemo(() => buildFolderTree(folders), [folders]);
  const flat = useMemo(() => flattenFolderTree(tree), [tree]);
  // The Circular editor's library is its two system folders: nothing is filed,
  // moved or foldered by it, so the pickers offer those two and the controls
  // that make folders are not drawn.
  const me = useContext(MeContext);
  const own = !!me && circularOnly(me.roles);
  const canBin = !!me && roleCan(me.roles, "website", "write");
  const bin = useBin(canBin);
  const pickerItems = useMemo(() => folderPickerItems(own ? folders.filter((x) => x.system) : folders), [folders, own]);

  // What the cover picker offers: every picture in the library, whatever folder
  // it is in and whatever the screen is currently filtered to. A cover normally
  // lives in a different folder from the document it belongs to, so offering
  // only the visible rows would offer an empty list on the screen where somebody
  // actually wants it. Sorted by name because a picker is something you read.
  const pictures = useMemo(
    () => (files ?? []).filter((x) => x.kind === "image").sort((a, b) => a.title.localeCompare(b.title)),
    [files],
  );

  // 🛑 SEARCH LOOKS EVERYWHERE, and the screen says so in both places at once.
  //
  // Searching the selected folder only would make the box a second filter on a
  // view that already has three, and throw away the one thing this library has
  // that Finder has not. So while there is a query the list is at All files:
  // the trail says All files, the rail highlights All files, and every row
  // carries the folder it actually lives in. `sel` is not cleared, only
  // overridden, so emptying the box puts you back where you were.
  const searching = query.trim() !== "";
  const effectiveSel: FolderSel = searching ? null : sel;
  const selNode = effectiveSel && effectiveSel !== UNFILED ? flat.find((n) => n.id === effectiveSel) : undefined;

  /** The folder ABOVE this one that switched members-only on, when this one is
   *  covered by inheritance rather than by its own setting. Named on the locked
   *  checkbox, so the reason it cannot be changed here is on the control. */
  const membersOnlyFrom = useMemo(() => {
    if (!selNode?.membersOnlyInherited) return null;
    const byId = new Map(folders.map((f) => [f.id, f]));
    let up = selNode.parentId ? byId.get(selNode.parentId) : undefined;
    // The tree is guarded against cycles, but a bounded walk cannot hang the
    // admin even if a raw SQL edit on the box makes one.
    for (let hops = 0; up && hops < folders.length; hops++) {
      if (up.membersOnly) return up.name;
      up = up.parentId ? byId.get(up.parentId) : undefined;
    }
    return null;
  }, [selNode, folders]);

  /** Root-first, the selected folder itself excluded — the clickable half of the
   *  trail. */
  const ancestors = useMemo(() => {
    const out: FolderNode<SiteFolderRow>[] = [];
    let up = selNode?.parentId ?? null;
    while (up) {
      const node = flat.find((n) => n.id === up);
      if (!node) break;
      out.unshift(node);
      up = node.parentId;
    }
    return out;
  }, [selNode, flat]);

  /** THE FOLDERS THAT SHOW AT THE TOP OF THE LIST — the single change that stops
   *  a parent full of subfolders reading as an empty folder, and the thing
   *  anybody means by "click into the folder". None during a search: a result
   *  list is results. */
  const childFolders = useMemo(() => {
    if (searching || effectiveSel === UNFILED || effectiveSel === BIN) return [];
    return effectiveSel === null ? tree : (selNode?.children ?? []);
  }, [searching, effectiveSel, tree, selNode]);

  // A selection has to stay visible: expand its ancestors whenever the tree
  // changes under it, and drop it if another session deleted the folder.
  useEffect(() => {
    if (!sel || sel === UNFILED || sel === BIN) return;
    const node = flat.find((n) => n.id === sel);
    if (!node) {
      setSel(null);
      return;
    }
    const ancestors: string[] = [];
    let parent = folders.find((x) => x.id === node.parentId);
    while (parent) {
      ancestors.push(parent.id);
      const up = parent.parentId;
      parent = up ? folders.find((x) => x.id === up) : undefined;
    }
    if (ancestors.some((a) => !expanded.includes(a))) setExpanded((prev) => [...new Set([...prev, ...ancestors])]);
  }, [flat, folders, sel, expanded]);

  const rows = useMemo(() => sortFiles((files ?? []).filter((file) => matches(file, effectiveSel, f, query)), sort), [files, effectiveSel, f, query, sort]);

  // Contextual counts: the current filters with this facet's own dimension
  // cleared, so a count says what ticking it would give you.
  const facetCount = (clear: Partial<Filters>, opt: (file: SiteFile) => boolean): number =>
    (files ?? []).reduce((n, file) => (matches(file, effectiveSel, { ...f, ...clear }, query) && opt(file) ? n + 1 : n), 0);

  const { saved, flash } = useSaveFlash();
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await reload();
      flash();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  const patch = (id: string, body: Record<string, unknown>) => run(() => api("PATCH", `/api/website/files/${id}`, body));
  const replace = (id: string, next: File) =>
    run(async () => {
      const body = new FormData();
      body.append("file", next);
      const r = await fetch(`/api/website/files/${id}/replace`, { method: "POST", body });
      const data: unknown = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${r.status}`);
    });
  // Enter saves as well as blur. Blur-only would mean typing a name and
  // pressing Enter looks like it saved and did nothing, and the value is then
  // lost to the next reload.
  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  const doUpload = async () => {
    if (!pending) return;
    setBusy(true);
    const added = await upload(pending, form);
    setBusy(false);
    if (!added) return;
    setPending(null);
    setForm({ title: "", folderId: "", year: "", alt: "" });
  };

  // ── Folder acts, all inline ───────────────────────────────────────────────

  const [creating, setCreating] = useState(false);
  const createIn = effectiveSel && effectiveSel !== UNFILED && effectiveSel !== BIN ? effectiveSel : null;
  const createFolder = async (name: string) => {
    if (!name.trim()) return;
    const ok = await run(() => api("POST", "/api/website/folders", { name, parentId: createIn }));
    if (ok) {
      setCreating(false);
      if (createIn) setExpanded((prev) => [...new Set([...prev, createIn])]);
    }
  };

  const [movingFolder, setMovingFolder] = useState(false);
  const [folderTarget, setFolderTarget] = useState<string | null>(null);
  const moveFolderItems = useMemo(
    () => (selNode ? folderPickerItems(folders, folderSubtreeIds(folders, selNode.id)) : []),
    [folders, selNode],
  );

  const [deletingFolder, setDeletingFolder] = useState(false);
  const deleteConsequence = (node: FolderNode<SiteFolderRow>): string => {
    const parentName = node.parentId ? (folders.find((x) => x.id === node.parentId)?.name ?? null) : null;
    const kids = node.children.length;
    const empty = !node.fileCount && !kids;
    const moves = empty
      ? "The folder is empty."
      : parentName
        ? `Everything in it moves to ${parentName}.`
        : node.fileCount && kids
          ? "Its files become unfiled and its folders move to the top level."
          : kids
            ? kids === 1
              ? "The folder in it moves to the top level."
              : `The ${kids} folders in it move to the top level.`
            : node.fileCount === 1
              ? "The file in it becomes unfiled."
              : `The ${node.fileCount} files in it become unfiled.`;
    // A Document list names its folder by id, so a page listing this one
    // would show nothing once it is gone: the service refuses it.
    const lists = folderLists[node.id] ?? [];
    if (lists.length) return `A Document list shows this folder on ${joinAnd(lists)}. Take it off ${lists.length === 1 ? "that page" : "those pages"} first.`;
    return empty ? moves : `${moves} Nothing is deleted.`;
  };

  /** What deleting a file takes with it: the library entry, and its row on any
   *  Document list that shows it. */
  const fileDeleteConsequence = (file: SiteFile): string => {
    const lists = fileLists[file.id] ?? [];
    const from = lists.length ? `, and comes off the Document ${lists.length === 1 ? "list" : "lists"} on ${joinAnd(lists)}` : "";
    // A home role deletes into a bin only Website reaches (services/site-file-bin.ts).
    const removed = `The file goes to the bin${from}.${canBin ? "" : " Website staff can restore it."}`;
    if (confirmLinks === "failed") return `${removed} Couldn't check what links to this file.`;
    if (confirmLinks?.length) return `${removed} ${confirmLinks.length === 1 ? "This links" : "These link"} to it and will stop working until it is restored: ${confirmLinks.join("; ")}.`;
    return `${removed} Any link to it stops working until it is restored.`;
  };

  // Position among siblings, for the reorder arrows.
  const siblings = selNode ? (selNode.parentId ? (flat.find((n) => n.id === selNode.parentId)?.children ?? []) : tree) : [];
  const siblingAt = selNode ? siblings.findIndex((n) => n.id === selNode.id) : -1;

  // ── Bulk move ─────────────────────────────────────────────────────────────

  const [movingFiles, setMovingFiles] = useState(false);
  const [filesTarget, setFilesTarget] = useState<string | null>(null);
  const shownSelected = selected.filter((id) => rows.some((r) => r.id === id));
  const moveSelected = async () => {
    const ok = await run(() => api("POST", "/api/website/files/move", { ids: shownSelected, folderId: filesTarget }));
    if (ok) {
      setMovingFiles(false);
      setSelected([]);
    }
  };

  // Deleting a published policy is not a one-click act. The service refuses
  // outright if the file is on a page; this is for the rest.
  const [confirming, setConfirming] = useState<SiteFile | null>(null);
  // What else links to it (emails, event pages, journal articles), read when
  // the warning opens: the scan reads every email and article, too much to
  // carry on each row of the list.
  // Null while the read is out, which keeps Delete disabled; "failed" says so
  // and lets Delete go ahead, as the service still refuses a file on a page.
  const [confirmLinks, setConfirmLinks] = useState<string[] | "failed" | null>(null);
  useEffect(() => {
    setConfirmLinks(null);
    if (!confirming) return;
    let live = true;
    api<{ links: string[] }>("GET", `/api/website/files/${confirming.id}`)
      .then((r) => live && setConfirmLinks(r.links))
      .catch(() => live && setConfirmLinks("failed"));
    return () => {
      live = false;
    };
  }, [confirming]);
  const remove = async () => {
    if (!confirming) return;
    setError(null);
    try {
      await api("DELETE", `/api/website/files/${confirming.id}`);
      setConfirming(null);
      await reload();
      await bin.reload();
    } catch (e) {
      // Most often "that file is on /a and /b" — the service refusing rather
      // than a failure, so it belongs on the page, not in the dialog.
      setError((e as Error).message);
      setConfirming(null);
    }
  };

  const hasFilters = f.kinds.length + f.used.length > 0 || query.trim() !== "";

  /** Going somewhere drops the tick-boxes with it: a selection carried into
   *  another folder is a bulk act aimed at rows you can no longer see. */
  const goTo = (next: FolderSel) => {
    setSel(next);
    setQuery("");
    setSelected([]);
  };

  // Section nav is not a filter — it stays visible; only the facets fold. 🛑 And
  // NOR IS THE FOLDER TREE, which is why it is here rather than below with the
  // facets: in the filter block it would read as one.
  const tools = (
    <>
      <WebsiteSidebar />
      <hr />
      <FolderTree
        tree={tree}
        sel={effectiveSel}
        onSelect={goTo}
        expanded={expanded}
        onToggle={(id) => setExpanded((prev) => toggleIn(prev, id))}
        allCount={files?.length ?? 0}
        unfiledCount={(files ?? []).filter((file) => file.folderId === null).length}
        binCount={bin.files === null ? null : bin.files.length}
      />
      <hr />
    </>
  );

  const sidebar = (
    <>
      <FacetHeader
        hasFilters={hasFilters}
        onClear={() => {
          setF(EMPTY_FILTERS);
          setQuery("");
        }}
      />
      <FacetGroup
        title="Type"
        items={FILE_KINDS.map((k) => ({
          id: k,
          label: fileKindLabel(k),
          checked: f.kinds.includes(k),
          count: facetCount({ kinds: [] }, (file) => file.kind === k),
          onToggle: () => setF((p) => ({ ...p, kinds: toggleIn(p.kinds, k) })),
        }))}
      />
      <FacetGroup
        title="Usage"
        items={(["used", "unused"] as const).map((u) => ({
          id: u,
          label: u === "used" ? "In use" : "Not used",
          checked: f.used.includes(u),
          count: facetCount({ used: [] }, (file) => (file.usedOn.length ? "used" : "unused") === u),
          onToggle: () => setF((p) => ({ ...p, used: toggleIn(p.used, u) })),
        }))}
      />
    </>
  );

  return (
    <ListLayout tools={tools} sidebar={sidebar} sheet={{ active: f.kinds.length + f.used.length, count: rows.length, noun: ["file", "files"], onClear: () => { setF(EMPTY_FILTERS); setQuery(""); } }}>
      {/* The header, Upload and all, is the drop box; a dropped file opens the
          same details form a chosen one does. */}
      <div data-file-drop ref={fileDropRef} className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-7 py-5">
        <h1 className="font-serif text-ui-page font-semibold">Files</h1>
        <div className="flex items-center gap-3">
          <input
            ref={fileRef}
            type="file"
            accept={FILE_ACCEPT}
            className="hidden"
            onChange={(e) => {
              const chosen = e.target.files?.[0] ?? null;
              e.target.value = "";
              setPending(chosen);
              if (chosen) {
                setForm({
                  title: chosen.name.replace(/\.[^.]+$/, ""),
                  // Land it in the folder being looked at.
                  folderId: createIn ?? "",
                  year: "",
                  alt: "",
                });
                setFormKey((k) => k + 1);
              }
            }}
          />
          <span className="text-ui-xs text-foreground-subtle">{FILE_LIMIT_TEXT}</span>
          {/* 🛑 IT STEPS DOWN WHILE A FILE IS PENDING. Picking a file opens the
              details form below, whose "Add" is what actually uploads, so the
              trigger for the errand must not outrank the form it has just opened.
              The picker is still here (you may want a different file), just not
              the loudest thing on a screen that is waiting on a name and a year. */}
          <button
            type="button"
            className={`btn ${pending ? "btn-secondary" : "btn-primary"}`}
            onClick={() => fileRef.current?.click()}
          >
            Upload
          </button>
        </div>
      </div>

      <ListSearchBar
        value={query}
        onChange={setQuery}
        onKeyDown={(e) => e.key === "Escape" && setQuery("")}
        label="Search files"
        placeholder="Search files by name…"
        hasFilters={hasFilters}
        onClearFilters={() => {
          setF(EMPTY_FILTERS);
          setQuery("");
        }}
      >
        <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
          Sort
          <select className={inputCls} value={sort} onChange={(e) => setSort(e.target.value as FileSort)} aria-label="Sort files by">
            {FILE_SORTS.map((s) => (
              <option key={s} value={s}>
                {FILE_SORT_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
      </ListSearchBar>

      {effectiveSel === BIN ? (
        <WebsiteFilesBin files={bin.files} reload={bin.reload} onRestored={reload} folders={pickerItems.map((f) => ({ id: f.id, label: f.label, membersOnly: folders.some((x) => x.id === f.id && (x.membersOnly || x.membersOnlyInherited)) }))} />
      ) : (
      <>
      {/* The place being looked at, and everything you can do to it. This bar
          IS the folder manager — there is no other screen. */}
      <div className="flex min-h-12 flex-wrap items-center gap-2 border-b border-border px-7 py-2">
        <Breadcrumb
          ancestors={ancestors}
          onSelect={goTo}
          query={query}
          sel={effectiveSel}
          current={
            selNode &&
            (selNode.system ? (
              <span className="px-1 font-medium">{selNode.name}</span>
            ) : (
              <RenameOnClick
                value={selNode.name}
                className="w-auto max-w-xs font-medium"
                onRename={(name) => run(() => api("PATCH", `/api/website/folders/${selNode.id}`, { name }))}
              />
            ))
          }
        />
        <div className="flex items-center gap-1">
          {creating ? (
            <input
              ref={(el) => el?.focus()}
              className={`${inputCls} w-56`}
              aria-label="New folder name"
              placeholder={selNode ? `New folder in ${selNode.name}` : "New folder"}
              onBlur={() => setCreating(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void createFolder(e.currentTarget.value);
                }
                if (e.key === "Escape") setCreating(false);
              }}
            />
          ) : (
            !own && (
              <button type="button" className="btn btn-ghost" onClick={() => setCreating(true)}>
                New folder
              </button>
            )
          )}
          {selNode && !own && (
            <>
              {!selNode.system && (
                <button type="button" className="btn btn-ghost" onClick={() => { setFolderTarget(null); setMovingFolder(true); }}>
                  Move…
                </button>
              )}
              <button
                type="button"
                disabled={siblingAt <= 0}
                className="px-1.5 text-ui-sm text-foreground-subtle hover:text-foreground disabled:opacity-30"
                aria-label={`Move ${selNode.name} up`}
                onClick={() => run(() => api("PATCH", `/api/website/folders/${selNode.id}`, { move: "up" }))}
              >
                ↑
              </button>
              <button
                type="button"
                disabled={siblingAt === siblings.length - 1}
                className="px-1.5 text-ui-sm text-foreground-subtle hover:text-foreground disabled:opacity-30"
                aria-label={`Move ${selNode.name} down`}
                onClick={() => run(() => api("PATCH", `/api/website/folders/${selNode.id}`, { move: "down" }))}
              >
                ↓
              </button>
              {/* Who may OPEN what is in here. The listing stays public either
                  way — titles and dates are findable, the files are not — which
                  is why the label says "open" and not "see".

                  Locked when a folder above carries it, and named so the answer
                  to "why can't I change this?" is on the control rather than in
                  somebody's head. Protection only ever widens downward: a
                  subfolder cannot opt its own contents back out. */}
              <label className="ml-2 flex min-h-11 items-center gap-1.5 text-ui-sm text-foreground-subtle pointer-fine:min-h-0">
                <input
                  type="checkbox"
                  checked={selNode.membersOnly || selNode.membersOnlyInherited}
                  disabled={selNode.membersOnlyInherited}
                  onChange={(e) => run(() => api("PATCH", `/api/website/folders/${selNode.id}`, { membersOnly: e.target.checked }))}
                />
                {membersOnlyFrom ? `Members only, from ${membersOnlyFrom}` : "Members only to open"}
              </label>
              {!selNode.system && (
                <button
                  type="button"
                  className="ml-1 inline-flex size-11 items-center justify-center align-middle text-foreground-subtle hover:text-bad pointer-fine:inline-block pointer-fine:size-auto"
                  aria-label={`Delete ${selNode.name}`}
                  onClick={() => setDeletingFolder(true)}
                >
                  <Trash />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="px-7 py-6">
        <Status message={error} className="text-ui-sm text-bad" />
        <Status message={saved ? "Saved." : null} className="text-ui-sm text-good" />

        {pending && (
          <div className="mb-6 rounded border border-border p-3">
            <p className="mono text-ui-xs text-foreground-subtle">{pending.name}</p>
            <div className="mt-2 grid gap-3 sm:grid-cols-[2fr_1fr_auto_auto]">
              <label className="flex flex-col gap-1">
                <span className={lbl}>Name</span>
                <input className={inputCls} value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
              </label>
              <div className="flex flex-col gap-1">
                <span className={lbl}>Folder</span>
                <TypeAhead
                  key={formKey}
                  items={pickerItems}
                  onPick={(it) => setForm((p) => ({ ...p, folderId: it.id }))}
                  onClear={() => setForm((p) => ({ ...p, folderId: "" }))}
                  initialValue={folderPathById(folders, form.folderId || null)}
                  placeholder="Unfiled"
                  ariaLabel="Folder"
                  inputClassName={`${inputCls} w-full`}
                  minChars={1}
                  suggestOnEmpty={8}
                />
              </div>
              {/* One field or the other, the way the row's own detail does it:
                  a year on a photograph and a screen-reader description on a
                  spreadsheet are both boxes nobody can fill in. */}
              {isPictureType(pending.type) ? (
                <label className="flex flex-col gap-1">
                  <span className={lbl}>Description (for screen readers)</span>
                  <input className={inputCls} value={form.alt} onChange={(e) => setForm((f) => ({ ...f, alt: e.target.value }))} />
                </label>
              ) : (
                <label className="flex flex-col gap-1">
                  <span className={lbl}>Year</span>
                  <input className={`${inputCls} w-24`} value={form.year} onChange={(e) => setForm((f) => ({ ...f, year: e.target.value }))} />
                </label>
              )}
              <div className="flex items-end gap-2">
                <button type="button" className="btn btn-ghost" onClick={() => setPending(null)}>
                  Cancel
                </button>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={doUpload}>
                  {busy ? "Uploading…" : "Add"}
                </button>
              </div>
            </div>
          </div>
        )}

        {shownSelected.length > 0 && (
          <div className="mb-4 flex items-center gap-3 rounded border border-border bg-recessed px-3 py-2 text-ui-sm">
            <span>
              {shownSelected.length} selected
            </span>
            {!own && (
              <button type="button" className="btn btn-ghost" onClick={() => { setFilesTarget(null); setMovingFiles(true); }}>
                Move to…
              </button>
            )}
            <button type="button" className="text-ui-xs text-primary hover:underline" onClick={() => setSelected([])}>
              Clear
            </button>
          </div>
        )}

        {files === null && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
        {files?.length === 0 && !pending && <p className="text-ui-sm text-foreground-subtle">No files yet.</p>}
        {/* A folder whose contents are all subfolders is not empty, so the
            folder rows count as something being here. */}
        {files !== null && files.length > 0 && rows.length === 0 && childFolders.length === 0 && (
          <p className="text-ui-sm text-foreground-subtle">
            {hasFilters ? "Nothing matches those filters." : "Nothing in this folder."}
          </p>
        )}

        {(rows.length > 0 || childFolders.length > 0) && (
          <>
            {/* ── The phone list (§91) ──────────────────────────────────────
                Below `lg` the table becomes a card per file: ~550px of fixed
                columns on a 390px screen would overprint the headings, collapse
                the Name column and push Open and the bin off the right-hand edge.

                🛑 A DOCUMENTED VARIANT, NOT A THIRD PATTERN — the same standing
                as the attendee card (EventAttendees.tsx), and for the same
                reason. `StackedCard` is a card whose whole body is ONE LINK to a
                record; this row opens nothing and is edited in place, and three
                of the things on it have no slot in that anatomy: the THUMBNAIL,
                which is how anybody picks a picture out of a list (FileThumb),
                the CHECKBOX, which is the only route to "Move to…" at this
                width, and the expanded USED-ON panel. What is shared is what
                should be: the `StackedCards` wrapper below carries the `lg:` and
                `print:` rules so this list cannot forget them, and the anatomy
                is §91's in §91's order — kicker, title, qualifiers, a rule, then
                figures with the actions pushed right. */}
            <StackedCards>
              {/* 🛑 THE SUBFOLDERS COME TO THE PHONE TOO. The folders in this
                  folder sit above its files, or a parent whose files live in its
                  subfolders reads as "Nothing in this folder"; below `lg` the rail
                  is a collapsed panel, where the tree is HARDEST to reach.

                  Same slots as the file card, one place at a time: the tile,
                  the name, everything under it, and the ›. No rename and no bin
                  here either — a folder's acts live in the bar above, next to
                  the folder they act on. */}
              {childFolders.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  aria-label={`Open ${n.name}`}
                  onClick={() => goTo(n.id)}
                  className="flex min-h-11 w-full items-center gap-3 border-t border-border py-2 text-left hover:bg-hover"
                >
                  <span className="shrink-0 pl-7">
                    <FolderThumb />
                  </span>
                  <span className="min-w-0 flex-1 text-body leading-snug">{n.name}</span>
                  <span className="mono tnum shrink-0 text-ui-xs text-foreground-subtle">{subtreeFileCount(n)}</span>
                  <span aria-hidden="true" className="shrink-0 pr-1 text-foreground-subtle">›</span>
                </button>
              ))}
              {rows.map((file) => {
                const expandedRow = open.includes(file.id);
                return (
                  <div key={file.id} className="border-t border-border py-2">
                    <div className="flex items-start gap-2">
                      {/* The 22px box is §61's documented exception, but it gets
                          a 44px row to be hit in all the same. */}
                      <label className="mt-1.5 flex min-h-11 w-11 shrink-0 items-center justify-center pointer-fine:w-auto">
                        <input
                          type="checkbox"
                          aria-label={`Select ${file.title}`}
                          checked={selected.includes(file.id)}
                          onChange={() => setSelected((prev) => toggleIn(prev, file.id))}
                        />
                      </label>
                      <span className="mt-3 shrink-0">
                        <FileThumb url={file.url} alt={file.alt} kind={file.kind} format={file.format} />
                      </span>
                      <div className="min-w-0 flex-1">
                        {/* KICKER (§91) — "whatever the list is sorted by", which
                            on a file manager is WHERE THE FILE IS: the rail
                            selects a folder, and on "All files" the folder is
                            the only thing saying which of two policies this is.
                            Still the click-to-edit cell, so a phone can re-file
                            one file without going through the bulk flow. */}
                        {/* 🛑 THE 44px IS ON THE BUTTON, NOT ON A WRAPPER (§61).
                            A `min-h-11` box AROUND the cell measures 44 and
                            leaves the thing you actually tap at 20. It is also
                            why neither cell truncates here: `truncate` is
                            `overflow:hidden` + `text-overflow:ellipsis`, which a
                            `display:flex` box does not apply to its text, so a
                            flex-centred button would clip every long title
                            mid-word with no ellipsis. Wrapping is the better
                            answer on a phone anyway — one column, no hover, and
                            a title reading "CEC Supervision Standards of …" is
                            not the row's identity. */}
                        <FolderCell
                          key={`${file.id}:${file.folderId ?? ""}`}
                          value={folderPathById(folders, file.folderId)}
                          ariaLabel={`Folder for ${file.title}`}
                          items={pickerItems}
                          fixed={own}
                          onPick={(id) => void patch(file.id, { folderId: id })}
                          className="flex min-h-11 items-center"
                          textCls="kicker"
                        />
                        <RenameOnClick
                          value={file.title}
                          onRename={(title) => void patch(file.id, { title })}
                          className="flex min-h-11 items-center"
                          textCls="text-body leading-snug text-foreground"
                        />
                        {/* QUALIFIER — provenance, not something anybody sorts
                            by, exactly as on the table row. It WRAPS here where
                            the table truncates: a phone has one column and no
                            hover, so an elided filename is a filename nobody can
                            read, and `break-words` keeps a long hyphenated name
                            inside the card. */}
                        <span
                          className="mono mt-1 block break-words px-1 text-ui-xs text-foreground-subtle"
                          title={file.originalFilename ? `Uploaded as ${file.originalFilename}` : file.filename}
                        >
                          {file.filename}
                          {file.width ? ` · ${file.width}×${file.height}` : ""}
                        </span>
                      </div>
                    </div>
                    {/* FIGURES, on their own rule, with the actions pushed right
                        — §91's last two slots. "Used on" is a figure rather than
                        a qualifier because it is the number deleting turns on. */}
                    <div className="mt-1.5 flex items-center gap-4 border-t border-border">
                      <span className="mono tnum text-ui-xs text-foreground-subtle">{fileSize(file.sizeBytes)}</span>
                      <button
                        type="button"
                        aria-expanded={expandedRow}
                        onClick={() => setOpen((o) => toggleIn(o, file.id))}
                        className={`flex min-h-11 items-center gap-1 text-ui-xs hover:underline ${file.usedOn.length ? "text-primary" : "text-foreground-subtle"}`}
                      >
                        {usedOnLabel(file.usedOn.length)}
                        <span aria-hidden="true">{expandedRow ? "▴" : "▾"}</span>
                      </button>
                      <a
                        href={file.url}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-auto flex min-h-11 items-center text-ui-xs text-primary no-underline hover:underline"
                      >
                        Open ↗
                      </a>
                      <button
                        type="button"
                        className="flex min-h-11 min-w-11 items-center justify-center text-foreground-subtle hover:text-bad"
                        aria-label={`Delete ${file.title}`}
                        onClick={() => setConfirming(file)}
                      >
                        <Trash />
                      </button>
                    </div>
                    {expandedRow && (
                      <div className="border-t border-border bg-surface px-1 py-3">
                        <FileDetail file={file} pictures={pictures} onPatch={(body) => void patch(file.id, body)} onReplace={(next) => void replace(file.id, next)} onEnter={onEnter} />
                      </div>
                    )}
                  </div>
                );
              })}
            </StackedCards>

            {/* The table, from `lg` up — and on paper at every width.
                `print:block` is load-bearing: `lg:` resolves against the PAPER
                width in print media, which is a width nothing here chose, so
                without it a printed list gets both layouts or neither depending
                on the sheet (StackedCards). Paper gets the table — it is the
                drawing with the column headings on it, and a sheet has no
                scrollbar to hide a column behind. */}
            <div className="hidden lg:block print:block">
            {/* Fixed layout with explicit widths: with `auto`, the filename column
                takes whatever it likes and squeezes the NAME field — the one thing
                on the row somebody types into — down to about fourteen characters.

                🛑 The braces are load-bearing. Without them this is not a comment
                but a TEXT NODE, and React renders it as a paragraph above the
                table. */}
            <table className="w-full table-fixed border-collapse text-ui-sm">
              <colgroup>
                <col className="w-11 pointer-fine:w-8" />
                <col className="w-16" />
                <col />
                <col className="w-56" />
                <col className="w-16" />
                <col className="w-28" />
                <col className="w-28 pointer-fine:w-20" />
              </colgroup>
              {/* Column headings over a list with no files in it are headings for
                  nothing — a folder that holds only folders shows its folders and
                  no "Name / Folder / Size / Used on". */}
              {rows.length > 0 && (
              <thead>
                <tr className="border-b border-border">
                  <th className="py-0 text-left pointer-fine:py-2">
                    <label className="flex min-h-11 w-full items-center pointer-fine:min-h-0">
                      <input
                        type="checkbox"
                        aria-label="Select all shown"
                        checked={rows.length > 0 && rows.every((r) => selected.includes(r.id))}
                        onChange={(e) => setSelected(e.target.checked ? rows.map((r) => r.id) : [])}
                      />
                    </label>
                  </th>
                  {/* The label is sr-only, NOT the cell: `sr-only` on a <th>
                      takes it out of flow, and a table-fixed row then shifts
                      every remaining header one column left. */}
                  <th className={`${lbl} py-2 text-left`}>
                    <span className="sr-only">Preview</span>
                  </th>
                  <th className={`${lbl} py-2 text-left`}>Name</th>
                  <th className={`${lbl} py-2 text-left`}>Folder</th>
                  <th className={`${lbl} py-2 text-left`}>Size</th>
                  <th className={`${lbl} py-2 text-left`}>Used on</th>
                  <th className={`${lbl} py-2 text-left`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              )}
              {/* 🛑 THE FOLDERS IN THIS FOLDER, ABOVE ITS FILES. Behind the rail's
                  disclosure triangle alone, a parent whose files live in its
                  subfolders would be a screen saying "Nothing in this folder" over a
                  folder with two hundred files in it.

                  In the SAME table as the files, on the same tile and the same
                  rhythm, because a separate block above the table is two lists
                  and this is one place. No rename and no bin here — a folder's
                  acts live in the bar above, next to the folder they act on, and
                  a second "Delete Policies" on the screen is a second thing to
                  aim at. */}
              <tbody>
                {childFolders.map((n) => (
                  <tr key={n.id} className="border-b border-border">
                    <td className="py-2.5 pr-2" />
                    <td className="py-2.5 pr-3">
                      <FolderThumb />
                    </td>
                    <td className="py-2.5 pr-3" colSpan={5}>
                      <button
                        type="button"
                        aria-label={`Open ${n.name}`}
                        onClick={() => goTo(n.id)}
                        className="flex min-h-11 w-full items-center gap-2 rounded px-1 py-0.5 text-left font-medium text-foreground hover:bg-hover pointer-fine:min-h-0"
                      >
                        <span className="min-w-0 truncate">{n.name}</span>
                        <span className="mono text-ui-xs font-normal text-foreground-subtle">{subtreeFileCount(n)}</span>
                        {/* Right AFTER the name, not floated to the far edge: the
                            row spans five columns, so `ml-auto` would put the one mark
                            that says "this goes somewhere" a thousand pixels from
                            the thing it goes into. */}
                        <span aria-hidden="true" className="text-foreground-subtle">›</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tbody>
                {rows.map((file) => {
                  const expandedRow = open.includes(file.id);
                  return (
                    <Fragment key={file.id}>
                    <tr className="border-b border-border align-top">
                      <td className="py-2.5 pr-2">
                        <label className="flex min-h-11 w-full items-center pointer-fine:min-h-0">
                          <input
                            type="checkbox"
                            aria-label={`Select ${file.title}`}
                            checked={selected.includes(file.id)}
                            onChange={() => setSelected((prev) => toggleIn(prev, file.id))}
                          />
                        </label>
                      </td>
                      <td className="py-2.5 pr-3">
                        {/* FileThumb: the same square the image pickers draw. */}
                        <FileThumb url={file.url} alt={file.alt} kind={file.kind} format={file.format} />
                      </td>
                      <td className="py-2.5 pr-3">
                        {/* The FILENAME sits under the name, not in a column of
                            its own: it is provenance, not something anybody sorts
                            or scans by. */}
                        <RenameOnClick value={file.title} onRename={(title) => void patch(file.id, { title })} />
                        <span
                          className="mono mt-1 block truncate text-ui-xs text-foreground-subtle"
                          title={file.originalFilename ? `Uploaded as ${file.originalFilename}` : file.filename}
                        >
                          {file.filename}
                          {file.width ? ` · ${file.width}×${file.height}` : ""}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <FolderCell
                          key={`${file.id}:${file.folderId ?? ""}`}
                          value={folderPathById(folders, file.folderId)}
                          ariaLabel={`Folder for ${file.title}`}
                          items={pickerItems}
                          fixed={own}
                          onPick={(id) => void patch(file.id, { folderId: id })}
                        />
                      </td>
                      <td className="py-2.5 pr-3 text-ui-xs text-foreground-subtle">{fileSize(file.sizeBytes)}</td>
                      <td className="py-2.5 pr-3">
                        {/* The question deleting turns on, on the row. Collapsed,
                            because the answer is usually one page and the list can
                            be six. */}
                        <button
                          type="button"
                          aria-expanded={expandedRow}
                          onClick={() => setOpen((o) => toggleIn(o, file.id))}
                          className={`inline-flex min-h-11 items-center gap-1 text-ui-xs hover:underline pointer-fine:min-h-0 ${file.usedOn.length ? "text-primary" : "text-foreground-subtle"}`}
                        >
                          {file.usedOn.length === 0
                            ? "No page"
                            : file.usedOn.length === 1
                              ? "1 page"
                              : `${file.usedOn.length} pages`}{" "}
                          <span aria-hidden="true">{expandedRow ? "▴" : "▾"}</span>
                        </button>
                      </td>
                      <td className="py-2.5 text-right">
                        <a href={file.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center align-middle text-ui-xs text-primary no-underline hover:underline pointer-fine:min-h-0 pointer-fine:align-baseline">
                          Open ↗
                        </a>
                        {/* A BIN, not a word in a row of words: delete is the one
                            control on this row somebody must be able to find and
                            to avoid. */}
                        <button
                          type="button"
                          className="ml-3 inline-flex size-11 items-center justify-center align-middle text-foreground-subtle hover:text-bad pointer-fine:inline-block pointer-fine:size-auto"
                          aria-label={`Delete ${file.title}`}
                          onClick={() => setConfirming(file)}
                        >
                          <Trash />
                        </button>
                      </td>
                    </tr>
                    {expandedRow && (
                      <tr className="border-b border-border bg-surface">
                        <td />
                        <td colSpan={6} className="py-3 pr-3">
                          {/* The same component the cards render, so the two cannot drift. */}
                          <FileDetail file={file} pictures={pictures} onPatch={(body) => void patch(file.id, body)} onReplace={(next) => void replace(file.id, next)} onEnter={onEnter} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            </div>
          </>
        )}
      </div>

      </>
      )}

      <Dialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={confirming ? `Delete ${confirming.title}?` : ""}
        consequence={confirming ? fileDeleteConsequence(confirming) : ""}
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" onClick={remove} disabled={confirmLinks === null}>
              Delete
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirming(null)}>
              Keep it
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      <Dialog
        open={deletingFolder && !!selNode}
        onClose={() => setDeletingFolder(false)}
        title={selNode ? `Delete ${selNode.name}?` : ""}
        consequence={selNode ? deleteConsequence(selNode) : ""}
        actions={
          <>
            <button
              type="button"
              className="btn btn-destructive-solid"
              disabled={!!selNode && (folderLists[selNode.id] ?? []).length > 0}
              onClick={async () => {
                const node = selNode;
                setDeletingFolder(false);
                if (!node) return;
                const ok = await run(() => api("DELETE", `/api/website/folders/${node.id}`));
                if (ok) setSel(node.parentId ?? null);
              }}
            >
              Delete
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setDeletingFolder(false)}>
              Keep it
            </button>
          </>
        }
      >
        {null}
      </Dialog>

      <Dialog
        open={movingFolder && !!selNode}
        onClose={() => setMovingFolder(false)}
        title={selNode ? `Move ${selNode.name}` : ""}
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              onClick={async () => {
                const node = selNode;
                if (!node) return;
                const ok = await run(() => api("PATCH", `/api/website/folders/${node.id}`, { parentId: folderTarget }));
                if (ok) setMovingFolder(false);
              }}
            >
              Move
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMovingFolder(false)}>
              Leave it where it is
            </button>
          </>
        }
      >
        <TypeAhead
          items={moveFolderItems}
          onPick={(it) => setFolderTarget(it.id)}
          onClear={() => setFolderTarget(null)}
          placeholder="Top level"
          ariaLabel="Move to folder"
          inputClassName={`${inputCls} w-full`}
          minChars={1}
          suggestOnEmpty={8}
          focusOnMount
        />
      </Dialog>

      <Dialog
        open={movingFiles}
        onClose={() => setMovingFiles(false)}
        title={shownSelected.length === 1 ? "Move 1 file" : `Move ${shownSelected.length} files`}
        actions={
          <>
            <button type="button" className="btn btn-primary" onClick={moveSelected}>
              Move
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMovingFiles(false)}>
              {shownSelected.length === 1 ? "Leave it where it is" : "Leave them where they are"}
            </button>
          </>
        }
      >
        <TypeAhead
          items={pickerItems}
          onPick={(it) => setFilesTarget(it.id)}
          onClear={() => setFilesTarget(null)}
          placeholder="Unfiled"
          ariaLabel="Move to folder"
          inputClassName={`${inputCls} w-full`}
          minChars={1}
          suggestOnEmpty={8}
          focusOnMount
        />
      </Dialog>
    </ListLayout>
  );
}

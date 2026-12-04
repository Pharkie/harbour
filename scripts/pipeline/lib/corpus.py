#!/usr/bin/env python3
"""Where the journal corpus is — the one answer, for every stage.

🛑 WHY THIS EXISTS. **Eight** files hard-coded `scripts/pipeline/private/`, which
is correct on a laptop and impossible anywhere else. (The design doc first said
six; the guard test in tests/test_corpus.py found `pipe9_issue_files.py` and
`split2_split_pdf.py` on top of that, and `split5_preflight_splits.py` on a
second pass. Eight is the counted number, and that test is what keeps it true.)

Running the pipeline on the server means each build works in its own directory,
so the root has to be an input rather than a constant. See
`docs/journal-pipeline-server.md`.

Nothing about a laptop run changes: with `HARBOUR_PIPELINE_CORPUS` unset the
answer is `scripts/pipeline/private`, exactly as before, and the README's
commands are unaltered.

    HARBOUR_PIPELINE_CORPUS=/work/<buildId> python3 html_pipeline/pipe4...

A corpus is a directory holding `input/` (whole-issue PDFs), `output/` (one
folder per issue) and `authors.json` (the name registry). Its PDFs may be
files there or, listed in its `pdfs.sha256`, in the store: see "Where a PDF's
bytes are" below. The server hands each
build one of these; a laptop has the one real one.

**The functions are deliberately not module-level constants.** A constant is
evaluated at import, so a test — or a process that sets the env after import —
gets the wrong root with no way to correct it, and the failure looks like a
missing file rather than a misconfiguration.
"""

import os
import re
from pathlib import Path

try:
    from lib.journal_identity import DEFAULT_STORE_DIR
except ModuleNotFoundError:  # run as a script from lib/
    from journal_identity import DEFAULT_STORE_DIR

#: Set this to run a stage against a corpus other than the checkout's own.
CORPUS_ENV = "HARBOUR_PIPELINE_CORPUS"

#: The registry of author names, which stages READ and split4 WRITES BACK TO.
#: It is state rather than configuration: it grows as new authors are published.
REGISTRY_NAME = "authors.json"


def default_root() -> Path:
    """`scripts/pipeline/private` — the corpus a checkout has by convention."""
    return Path(__file__).resolve().parents[1] / "private"


def corpus_root() -> Path:
    """The corpus root: `HARBOUR_PIPELINE_CORPUS`, or the checkout's own."""
    configured = os.environ.get(CORPUS_ENV)
    return Path(configured).expanduser() if configured else default_root()


def input_dir() -> Path:
    """Whole-issue PDFs, named `<volume>.<issue>.pdf`."""
    return corpus_root() / "input"


def output_dir() -> Path:
    """One directory per issue, named `<volume>.<issue>`."""
    return corpus_root() / "output"


def issue_dir(volume: str) -> Path:
    """The working directory for one issue, e.g. `output/37.2`."""
    return output_dir() / str(volume)


def registry_path() -> Path:
    """The author registry. May not exist yet — a new corpus has no authors."""
    return corpus_root() / REGISTRY_NAME


# ─── Where a PDF's bytes are ──────────────────────────────────────────────────
#
# A corpus's PDFs (input/*.pdf, output/<issue>/*.pdf) are in one of two
# layouts, and every stage handles both. Either the corpus holds them as files
# (Git LFS, before the cut-over), or the corpus's manifest, `pdfs.sha256`
# (shasum lines, paths relative to the corpus root), names each by its sha256
# and the bytes are in the store, `$SEA_JOURNAL_PDFS/store/<sha256>.pdf`
# (default `DEFAULT_STORE_DIR` under the home directory, lib/journal_identity.py).
# Where the manifest lists a path it wins.
#
# A stage keeps the PDF's TREE path (outputs are named after it: figures and
# .raw.html sit beside the split PDF) and calls `locate_pdf` only where it
# opens the file. Never skip a missing PDF quietly: `locate_pdf` raises
# `MissingPdf`, naming the path and the hash.

#: The store of PDFs by hash.
STORE_ENV = "SEA_JOURNAL_PDFS"

#: The corpus's manifest of PDFs, at the corpus root (the corpus repository's backfill/).
MANIFEST_NAME = "pdfs.sha256"

_LFS_POINTER = b"version https://git-lfs"
_MANIFEST_LINE = re.compile(r"([0-9a-f]{64}) [ *](.+)")
_manifests: dict = {}


class MissingPdf(FileNotFoundError):
    """A PDF that should be there and is not, or is not a PDF."""


def store_root() -> Path:
    """`$SEA_JOURNAL_PDFS`, or `DEFAULT_STORE_DIR` under the home directory."""
    configured = os.environ.get(STORE_ENV)
    return Path(configured).expanduser() if configured else Path.home().joinpath(*DEFAULT_STORE_DIR)


def store_file(sha256: str) -> Path:
    return store_root() / "store" / f"{sha256}.pdf"


def parse_manifest(text: str, label: str = MANIFEST_NAME) -> dict:
    """`<sha256>  <path>` lines to {path: sha256}. A malformed line raises."""
    out = {}
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        m = _MANIFEST_LINE.fullmatch(line)
        if not m:
            raise ValueError(f"{label}:{n}: not a '<sha256>  <path>' line: {line[:80]}")
        out[m.group(2)] = m.group(1)
    return out


def _manifest_for(path: str):
    """(corpus root, manifest file, {path: sha256}) for the nearest ancestor holding a manifest, or None."""
    d = os.path.dirname(os.path.abspath(path))
    while True:
        f = os.path.join(d, MANIFEST_NAME)
        try:
            at = os.stat(f).st_mtime_ns
        except OSError:
            at = None
        if at is not None:
            seen = _manifests.get(f)
            if not seen or seen[0] != at:
                with open(f, encoding="utf-8") as fh:
                    _manifests[f] = (at, parse_manifest(fh.read(), f))
            return d, f, _manifests[f][1]
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent


def _listed(path: str):
    """(manifest file, relative path, sha256 or None), or None without a manifest."""
    m = _manifest_for(path)
    if not m:
        return None
    root, f, entries = m
    rel = os.path.relpath(os.path.abspath(path), root).replace(os.sep, "/")
    return f, rel, entries.get(rel)


def pdf_known(path) -> bool:
    """Whether a PDF is there: its manifest lists it, or the file exists. Opening it may still raise."""
    hit = _listed(str(path))
    return bool(hit and hit[2]) or os.path.exists(path)


def locate_pdf(path) -> Path:
    """The file to open for the PDF at tree path `path`.

    The store's copy when the corpus's manifest lists it, else the file itself.
    Raises `MissingPdf` when the store lacks the hash, when neither has it, or
    when the file is an LFS pointer that was never pulled.
    """
    hit = _listed(str(path))
    if hit and hit[2]:
        stored = store_file(hit[2])
        if not stored.exists():
            raise MissingPdf(f"{path}: the manifest gives sha256 {hit[2]}, and {stored} is not in the store "
                             f"(restore it: tools/pdfs.sh fetch {hit[2]})")
        return stored
    if not os.path.exists(path):
        raise MissingPdf(f"{path}: no such PDF" + (f", and {hit[0]} does not list {hit[1]}" if hit else ""))
    with open(path, "rb") as fh:
        head = fh.read(len(_LFS_POINTER))
    if head == _LFS_POINTER:
        raise MissingPdf(f"{path} is a Git LFS pointer, not the PDF: run git lfs pull in that checkout")
    return Path(path)


def corpus_pdfs(directory) -> list:
    """The PDFs directly in `directory` (e.g. input/): files there and manifest entries, by tree path."""
    directory = os.path.abspath(directory)
    found = {os.path.join(directory, n) for n in os.listdir(directory) if n.endswith(".pdf")} \
        if os.path.isdir(directory) else set()
    m = _manifest_for(os.path.join(directory, "_"))
    if m:
        root, _, entries = m
        for rel in entries:
            p = os.path.join(root, rel)
            if os.path.dirname(p) == directory:
                found.add(p)
    return sorted(found)


if __name__ == "__main__":
    # For the shell stages: `corpus.py locate <pdf>` prints the file to open;
    # `corpus.py list <dir>` prints the PDFs a folder holds, by tree path.
    import sys

    cmd, arg = (sys.argv[1:3] + [None, None])[:2]
    try:
        if cmd == "locate" and arg:
            print(locate_pdf(arg))
        elif cmd == "list" and arg:
            print("\n".join(corpus_pdfs(arg)))
        else:
            sys.exit("usage: corpus.py locate <pdf> | list <dir>")
    except MissingPdf as e:
        sys.exit(f"ERROR: {e}")

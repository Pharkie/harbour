#!/usr/bin/env python3
"""Build the issue-level files: issue.pdf and cover.jpg, in the issue's own folder.

Usage:
    python3 scripts/pipeline/html_pipeline/pipe9_issue_files.py <toc.json>...
    python3 scripts/pipeline/html_pipeline/pipe9_issue_files.py <toc.json> --overwrite
    python3 scripts/pipeline/html_pipeline/pipe9_issue_files.py <toc.json> --dry-run

This replaces pipe9_issue_galleys.sh, which did the same re-save and then spent
two hundred lines putting the result inside OJS -- docker exec, a mysql insert
into issue_files and issue_galleys, a chown to www-data. None of that survives
OJS. What does survive is the re-save itself: fitz's garbage collection and
deflate typically take a third off an InDesign export, and the reader downloads
the difference.

scripts/ops/import-issue.ts looks in the issue folder for `issue.pdf` (matched
as /^issue\\.pdf$/i) and for a cover (/^cover\\.(jpe?g|png|tiff?|webp)$/i), and
its dry run reports both as missing when they are not there. That is why they
are written here rather than anywhere tidier.

The cover is the first page of the issue PDF at 2x, JPEG quality 85 -- the same
render pipe6_ojs_xml.generate_cover_image did before base64-ing it into the OJS
import. It was the only other part of that module worth keeping.

Source PDF, in order: `source_pdf` from toc.json, then private/input/<vol>.<iss>.pdf,
then private/input/<vol>.pdf for the single-issue volumes. A hand-cleaned
issue-galley.pdf beside toc.json wins over all of them -- that is how 33.2 was
handled, and re-saving a file somebody has already fixed by hand would undo the
fix.
"""

import argparse
import json
import sys
from pathlib import Path

try:
    import fitz  # PyMuPDF
except ImportError:
    print('ERROR: PyMuPDF not installed. pip install -r scripts/pipeline/requirements.txt',
          file=sys.stderr)
    sys.exit(1)

PIPELINE_DIR = Path(__file__).resolve().parent.parent
# 🛑 The sys.path insert has to come FIRST. Run as a script rather than under
# pytest, `lib` is not importable until the pipeline directory is on the path --
# and the unit tests do not catch it, because pytest has already put it there.
sys.path.insert(0, str(PIPELINE_DIR))
# The corpus root is an input, not a constant -- see lib/corpus.py.
from lib.corpus import input_dir, locate_pdf, pdf_known  # noqa: E402


def find_source_pdf(toc_path, toc):
    """Locate the whole-issue PDF for an issue, or return None.

    Also returns whether the file is pre-cleaned, in which case it is copied
    rather than re-saved.
    """
    vol_dir = Path(toc_path).resolve().parent

    presaved = vol_dir / 'issue-galley.pdf'
    if pdf_known(presaved):
        return presaved, True

    candidates = []

    # toc.json records source_pdf relative to the repository root it was
    # written under, which is not this one for anything produced before the
    # pipeline moved. Keep the filename, look in the input directory.
    stored = toc.get('source_pdf') or ''
    if stored:
        literal = stored[2:] if stored.startswith('./') else stored
        candidates.append(Path(literal))
        candidates.append(input_dir() / Path(stored).name)

    vol = toc.get('volume')
    iss = toc.get('issue', toc.get('number'))
    if vol is not None:
        if iss:
            candidates.append(input_dir() / f'{vol}.{iss}.pdf')
        # Volumes 1-5 are single-issue and named by volume alone.
        candidates.append(input_dir() / f'{vol}.pdf')

    for candidate in candidates:
        if pdf_known(candidate):
            return candidate, False
    return None, False


def build_issue_files(toc_path, overwrite=False, dry_run=False):
    """Write issue.pdf and cover.jpg beside toc.json. Returns report lines."""
    toc_path = Path(toc_path)
    vol_dir = toc_path.resolve().parent
    label = vol_dir.name

    with open(toc_path) as f:
        toc = json.load(f)

    pdf_out = vol_dir / 'issue.pdf'
    cover_out = vol_dir / 'cover.jpg'
    want_pdf = overwrite or not pdf_out.exists()
    want_cover = overwrite or not cover_out.exists()

    lines = []
    if not want_pdf:
        lines.append(f'skip  {label}: issue.pdf exists ({pdf_out.stat().st_size:,}b, --overwrite to rebuild)')
    if not want_cover:
        lines.append(f'skip  {label}: cover.jpg exists ({cover_out.stat().st_size:,}b, --overwrite to rebuild)')
    if not (want_pdf or want_cover):
        return lines

    source, presaved = find_source_pdf(toc_path, toc)
    if source is None:
        return lines + [f'FAIL  {label}: no source PDF (looked in {input_dir()})']
    # `source` is the tree path; `readable` the file to open (the store's copy
    # when the manifest lists it). A listed PDF the store lacks raises.
    readable = locate_pdf(source)

    if want_pdf:
        if presaved:
            data = readable.read_bytes()
            detail = f'{len(data):,}b (pre-saved {source.name})'
        else:
            doc = fitz.open(readable)
            pages = len(doc)
            # garbage=3 drops unreferenced objects and merges duplicates;
            # deflate compresses the streams. Same call the OJS script made.
            data = doc.tobytes(garbage=3, deflate=True)
            doc.close()
            detail = f'{pages}p {readable.stat().st_size:,} -> {len(data):,}b'
        if dry_run:
            lines.append(f'ok    {label}: {detail} [dry-run, would write issue.pdf]')
        else:
            pdf_out.write_bytes(data)
            lines.append(f'ok    {label}: {detail} -> issue.pdf')

    if want_cover:
        doc = fitz.open(readable)
        # 2x for a thumbnail that still reads at display size.
        pix = doc[0].get_pixmap(matrix=fitz.Matrix(2, 2))
        img = pix.tobytes('jpeg', jpg_quality=85)
        doc.close()
        detail = f'{pix.width}x{pix.height} {len(img):,}b'
        if dry_run:
            lines.append(f'ok    {label}: {detail} [dry-run, would write cover.jpg]')
        else:
            cover_out.write_bytes(img)
            lines.append(f'ok    {label}: {detail} -> cover.jpg')

    return lines


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('toc_files', nargs='+', help='toc.json file(s)')
    parser.add_argument('--overwrite', action='store_true',
                        help='rebuild the files even if they are already there')
    parser.add_argument('--dry-run', action='store_true',
                        help='report what would be written; write nothing')
    args = parser.parse_args()

    failed = 0
    for toc_file in args.toc_files:
        try:
            lines = build_issue_files(toc_file, args.overwrite, args.dry_run)
        except Exception as exc:  # a bad PDF should not stop the other issues
            lines = [f'FAIL  {toc_file}: {exc}']
        for line in lines:
            if line.startswith('FAIL'):
                failed += 1
                print(line, file=sys.stderr)
            else:
                print(line)

    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())

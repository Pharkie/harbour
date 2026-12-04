"""Tests for pipe9_issue_files.py — the issue.pdf and cover.jpg the importer reads.

The filenames are not a matter of taste: scripts/ops/import-issue.ts matches
`/^issue\\.pdf$/i` and `/^cover\\.(jpe?g|png|tiff?|webp)$/i` in the issue folder
and reports both as missing otherwise. The patterns below are copied from
src/services/journal-import.ts (read 2026-08-18) and asserted against the names
this script actually writes, so a rename on either side fails here.
"""

import json
import os
import re
import sys

import fitz
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from html_pipeline.pipe9_issue_files import build_issue_files, find_source_pdf
from lib.corpus import CORPUS_ENV

# Verbatim from src/services/journal-import.ts.
IMPORTER_ISSUE_PDF = re.compile(r'^issue\.pdf$', re.IGNORECASE)
IMPORTER_COVER = re.compile(r'^cover\.(jpe?g|png|tiff?|webp)$', re.IGNORECASE)


def make_issue(tmp_path, pages=3, with_toc=True):
    """An issue folder with a real PDF beside it, as the pipeline leaves one."""
    issue_dir = tmp_path / '37.2'
    issue_dir.mkdir()
    src = tmp_path / 'input'
    src.mkdir()

    doc = fitz.open()
    for n in range(pages):
        doc.new_page().insert_text((72, 72), f'page {n + 1}')
    pdf_path = src / '37.2.pdf'
    doc.save(pdf_path)
    doc.close()

    toc = issue_dir / 'toc.json'
    if with_toc:
        toc.write_text(json.dumps(
            {'volume': 37, 'issue': 2, 'source_pdf': str(pdf_path), 'articles': []}))
    return issue_dir, toc, pdf_path


def test_writes_the_two_names_the_importer_looks_for(tmp_path):
    issue_dir, toc, _ = make_issue(tmp_path)

    build_issue_files(toc)

    written = sorted(p.name for p in issue_dir.iterdir() if p.name != 'toc.json')
    assert written == ['cover.jpg', 'issue.pdf']
    assert any(IMPORTER_ISSUE_PDF.match(n) for n in written)
    assert any(IMPORTER_COVER.match(n) for n in written)


def test_the_pdf_it_writes_is_a_readable_pdf_of_the_same_length(tmp_path):
    issue_dir, toc, _ = make_issue(tmp_path, pages=5)

    build_issue_files(toc)

    doc = fitz.open(issue_dir / 'issue.pdf')
    assert len(doc) == 5
    doc.close()


def test_the_cover_is_the_first_page_as_a_jpeg(tmp_path):
    issue_dir, toc, _ = make_issue(tmp_path)

    build_issue_files(toc)

    data = (issue_dir / 'cover.jpg').read_bytes()
    assert data[:3] == b'\xff\xd8\xff', 'not a JPEG'

    page = fitz.open(issue_dir / 'issue.pdf')[0]
    pix = fitz.Pixmap(data)
    # Rendered at 2x, so the bitmap is twice the page's size in points.
    assert (pix.width, pix.height) == (round(page.rect.width * 2),
                                       round(page.rect.height * 2))


def test_dry_run_writes_nothing(tmp_path):
    issue_dir, toc, _ = make_issue(tmp_path)

    lines = build_issue_files(toc, dry_run=True)

    assert [p.name for p in issue_dir.iterdir()] == ['toc.json']
    assert all(line.startswith('ok') for line in lines)
    assert all('dry-run' in line for line in lines)


def test_existing_files_are_left_alone_until_overwrite(tmp_path):
    issue_dir, toc, _ = make_issue(tmp_path)
    build_issue_files(toc)
    (issue_dir / 'issue.pdf').write_bytes(b'hand-corrected')

    lines = build_issue_files(toc)
    assert (issue_dir / 'issue.pdf').read_bytes() == b'hand-corrected'
    assert any(line.startswith('skip') for line in lines)

    build_issue_files(toc, overwrite=True)
    assert (issue_dir / 'issue.pdf').read_bytes() != b'hand-corrected'


def test_a_presaved_galley_is_copied_not_resaved(tmp_path):
    """33.2 has a hand-cleaned issue-galley.pdf. Re-saving it would undo the fix."""
    issue_dir, toc, _ = make_issue(tmp_path)
    doc = fitz.open()
    doc.new_page()
    doc.save(issue_dir / 'issue-galley.pdf')
    doc.close()
    presaved = (issue_dir / 'issue-galley.pdf').read_bytes()

    source, is_presaved = find_source_pdf(toc, json.loads(toc.read_text()))
    assert is_presaved and source.name == 'issue-galley.pdf'

    build_issue_files(toc)
    assert (issue_dir / 'issue.pdf').read_bytes() == presaved


def test_stale_source_pdf_falls_back_to_the_input_directory(tmp_path, monkeypatch):
    """toc.json records source_pdf against the old repository root, so the
    stored path is dead. The volume-numbered file in the corpus's input/ is
    what actually gets used."""
    _, toc, pdf_path = make_issue(tmp_path)
    toc.write_text(json.dumps({
        'volume': 37, 'issue': 2,
        'source_pdf': './backfill/private/input/37.2.pdf',  # the real stored shape
        'articles': [],
    }))
    # make_issue() puts the PDF in tmp_path/input, so tmp_path IS a corpus.
    monkeypatch.setenv(CORPUS_ENV, str(tmp_path))

    source, presaved = find_source_pdf(toc, json.loads(toc.read_text()))

    assert source == pdf_path and not presaved


def test_no_source_anywhere_is_reported(tmp_path, monkeypatch):
    _, toc, pdf_path = make_issue(tmp_path)
    toc.write_text(json.dumps({
        'volume': 37, 'issue': 2,
        'source_pdf': './backfill/private/input/37.2.pdf',
        'articles': [],
    }))
    empty_corpus = tmp_path / 'empty-corpus'
    (empty_corpus / 'input').mkdir(parents=True)
    monkeypatch.setenv(CORPUS_ENV, str(empty_corpus))

    assert find_source_pdf(toc, json.loads(toc.read_text())) == (None, False)
    lines = build_issue_files(toc)
    assert any(line.startswith('FAIL') and 'no source PDF' in line for line in lines)


def test_missing_source_reports_rather_than_raises(tmp_path, monkeypatch):
    issue_dir = tmp_path / '37.2'
    issue_dir.mkdir()
    toc = issue_dir / 'toc.json'
    toc.write_text(json.dumps({'volume': 99, 'issue': 9, 'articles': []}))
    monkeypatch.setenv(CORPUS_ENV, str(tmp_path / 'nowhere'))

    lines = build_issue_files(toc)

    assert len(lines) == 1 and lines[0].startswith('FAIL')
    assert not (issue_dir / 'issue.pdf').exists()

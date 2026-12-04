"""Tests for lib/paths.py — finding an article's split PDF after the move.

The value being resolved is not invented here. Every toc.json written before
the pipeline moved into Harbour stores `split_pdf` relative to the *old*
repository root, and STALE_SPLIT_PDF below is copied from the real 37.2
toc.json of the old backfill tree. test_real_toc_is_still_stale
re-reads that file when it is on the machine, so this constant cannot quietly
stop describing the data it is standing in for.
"""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.paths import article_pdf

# Verbatim from the old backfill tree's output/37.2/toc.json.
STALE_SPLIT_PDF = './backfill/private/output/37.2/01-editorial.pdf'
# Through the checkout's private/ link, like every other test that reads the
# corpus, so a checkout without one (the gate's, CI's) skips it.
REAL_TOC = Path(__file__).resolve().parents[1] / 'private' / 'output/37.2/toc.json'


def test_resolves_beside_the_toc_when_the_stored_path_is_stale(tmp_path):
    """The move invalidated every stored path. The sibling is what counts."""
    pdf = tmp_path / '01-editorial.pdf'
    pdf.write_bytes(b'%PDF-1.4\n')
    toc = tmp_path / 'toc.json'

    found = article_pdf(toc, {'split_pdf': STALE_SPLIT_PDF})

    assert found == str(pdf)
    assert os.path.exists(found)


def test_article_without_a_split_pdf_returns_none(tmp_path):
    assert article_pdf(tmp_path / 'toc.json', {}) is None
    assert article_pdf(tmp_path / 'toc.json', {'split_pdf': ''}) is None
    assert article_pdf(tmp_path / 'toc.json', None) is None


def test_falls_back_to_the_stored_path_when_there_is_no_sibling(tmp_path):
    """A toc.json may deliberately point outside its own folder."""
    elsewhere = tmp_path / 'elsewhere'
    elsewhere.mkdir()
    pdf = elsewhere / '01-editorial.pdf'
    pdf.write_bytes(b'%PDF-1.4\n')

    issue_dir = tmp_path / '37.2'
    issue_dir.mkdir()
    found = article_pdf(issue_dir / 'toc.json', {'split_pdf': str(pdf)})

    assert found == str(pdf)


def test_missing_pdf_returns_a_path_rather_than_none(tmp_path):
    """Callers decide whether a missing PDF is a skip or an error; returning
    None for both "no PDF recorded" and "PDF not on disk" would take that
    decision away from them."""
    found = article_pdf(tmp_path / 'toc.json', {'split_pdf': STALE_SPLIT_PDF})
    assert found is not None
    assert not os.path.exists(found)


@pytest.mark.skipif(not REAL_TOC.exists(), reason='needs the private journal corpus')
def test_real_toc_is_still_stale():
    """If the source repo's toc.json ever stops carrying an old-root path, the
    constant above is describing something that no longer exists."""
    articles = json.loads(REAL_TOC.read_text())['articles']
    stored = articles[0]['split_pdf']
    assert stored == STALE_SPLIT_PDF, (
        f'The real toc.json now says {stored!r}. Update STALE_SPLIT_PDF.')
    assert not os.path.exists(stored.lstrip('./')), (
        'The stale path resolves from this working directory, so it is not '
        'stale and this test proves nothing.')


# ── the issue PDF ────────────────────────────────────────────────────────────
# source_pdf has the same repo-relative problem as split_pdf, but the file is
# NOT a sibling of toc.json, so it resolves against the input directory instead.
STALE_SOURCE_PDF = './backfill/private/input/37.2.pdf'


def test_issue_pdf_falls_back_to_the_input_dir_when_the_stored_path_is_stale(tmp_path):
    from lib.paths import issue_pdf

    inp = tmp_path / 'input'
    inp.mkdir()
    (inp / '37.2.pdf').write_bytes(b'%PDF-1.4\n')
    toc = tmp_path / 'output' / '37.2' / 'toc.json'
    toc.parent.mkdir(parents=True)

    found = issue_pdf(toc, {'volume': 37, 'issue': 2, 'source_pdf': STALE_SOURCE_PDF},
                      input_dir=str(inp))

    assert found == str(inp / '37.2.pdf')


def test_issue_pdf_finds_a_single_issue_volume_by_volume_alone(tmp_path):
    """Volumes 1-5 are one issue each and named <vol>.pdf."""
    from lib.paths import issue_pdf

    inp = tmp_path / 'input'
    inp.mkdir()
    (inp / '3.pdf').write_bytes(b'%PDF-1.4\n')
    toc = tmp_path / 'toc.json'

    assert issue_pdf(toc, {'volume': 3, 'issue': 1}, input_dir=str(inp)) == str(inp / '3.pdf')


def test_issue_pdf_returns_none_when_there_is_nothing(tmp_path):
    from lib.paths import issue_pdf

    empty = tmp_path / 'input'
    empty.mkdir()
    assert issue_pdf(tmp_path / 'toc.json',
                     {'volume': 99, 'issue': 9, 'source_pdf': STALE_SOURCE_PDF},
                     input_dir=str(empty)) is None

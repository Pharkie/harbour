"""Tests for lib/corpus.py's PDF resolution: a corpus's PDFs as files (Git LFS)
or listed in its manifest, `pdfs.sha256`, with the bytes in the store.

What matters: the manifest wins where it lists a path; a tree file still works
where it does not (a corpus before the cut-over); and a PDF that should be
there and is not raises, naming its path and hash, instead of being skipped.

Run: pytest scripts/pipeline/tests/test_corpus_pdfs.py -v
"""

import hashlib
import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.corpus import STORE_ENV, MissingPdf, corpus_pdfs, locate_pdf, parse_manifest, pdf_known, store_file  # noqa: E402
from lib.paths import article_pdf, issue_pdf  # noqa: E402

PRINT = b"%PDF-1.4 print of 37.2\n"
ARTICLE = b"%PDF-1.4 01-editorial\n"


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


@pytest.fixture
def corpus(tmp_path, monkeypatch):
    """A corpus after the cut-over: a manifest, no PDF files, the bytes in the store."""
    monkeypatch.setenv(STORE_ENV, str(tmp_path / "pdfs"))
    root = tmp_path / "backfill"
    (root / "output" / "37.2").mkdir(parents=True)
    (root / "input").mkdir()
    (tmp_path / "pdfs" / "store").mkdir(parents=True)
    for b in (PRINT, ARTICLE):
        store_file(sha(b)).write_bytes(b)
    (root / "pdfs.sha256").write_text(
        f"{sha(PRINT)}  input/37.2.pdf\n{sha(ARTICLE)}  output/37.2/01-editorial.pdf\n")
    return root


def test_a_listed_pdf_is_read_from_the_store(corpus):
    pdf = corpus / "output" / "37.2" / "01-editorial.pdf"
    assert pdf_known(pdf)
    assert locate_pdf(pdf).read_bytes() == ARTICLE


def test_the_manifest_wins_over_a_stale_tree_copy(corpus):
    """`git rm --cached` leaves the old file on disk; the manifest's hash is the truth."""
    pdf = corpus / "output" / "37.2" / "01-editorial.pdf"
    pdf.write_bytes(b"%PDF-1.4 an older cut\n")
    assert locate_pdf(pdf).read_bytes() == ARTICLE


def test_a_listed_pdf_missing_from_the_store_raises_with_path_and_hash(corpus):
    store_file(sha(ARTICLE)).unlink()
    pdf = corpus / "output" / "37.2" / "01-editorial.pdf"
    with pytest.raises(MissingPdf) as e:
        locate_pdf(pdf)
    assert str(pdf) in str(e.value) and sha(ARTICLE) in str(e.value)


def test_a_pdf_in_neither_raises(corpus):
    with pytest.raises(MissingPdf, match="does not list output/37.2/02-gone.pdf"):
        locate_pdf(corpus / "output" / "37.2" / "02-gone.pdf")


def test_before_the_cut_over_the_tree_file_is_read(tmp_path):
    pdf = tmp_path / "output" / "37.2" / "01-editorial.pdf"
    pdf.parent.mkdir(parents=True)
    pdf.write_bytes(ARTICLE)
    assert locate_pdf(pdf) == pdf


def test_an_unpulled_lfs_pointer_raises(tmp_path):
    pdf = tmp_path / "01-editorial.pdf"
    pdf.write_text(f"version https://git-lfs.github.com/spec/v1\noid sha256:{sha(ARTICLE)}\nsize 22\n")
    with pytest.raises(MissingPdf, match="LFS pointer"):
        locate_pdf(pdf)


def test_the_path_helpers_find_listed_pdfs(corpus):
    """split_pdf and source_pdf resolve to tree paths the manifest lists, with no file there."""
    toc = corpus / "output" / "37.2" / "toc.json"
    art = {"split_pdf": "./backfill/private/output/37.2/01-editorial.pdf"}
    assert article_pdf(toc, art) == str(corpus / "output" / "37.2" / "01-editorial.pdf")
    found = issue_pdf(toc, {"volume": 37, "issue": 2}, input_dir=str(corpus / "input"))
    assert found == str(corpus / "input" / "37.2.pdf")
    assert locate_pdf(found).read_bytes() == PRINT


def test_a_folder_lists_its_files_and_its_manifest_entries(corpus):
    (corpus / "input" / "38.1.pdf").write_bytes(b"%PDF-1.4 new, not added yet\n")
    assert corpus_pdfs(corpus / "input") == [str(corpus / "input" / "37.2.pdf"), str(corpus / "input" / "38.1.pdf")]


def test_issue_files_build_from_the_store(corpus, monkeypatch):
    """pipe9 writes issue.pdf and cover.jpg from a print issue only the manifest lists."""
    fitz = pytest.importorskip("fitz")
    from html_pipeline.pipe9_issue_files import build_issue_files

    doc = fitz.open()
    doc.new_page().insert_text((72, 72), "Existential Analysis 37.2")
    real = doc.tobytes()
    store_file(sha(real)).write_bytes(real)
    (corpus / "pdfs.sha256").write_text(f"{sha(real)}  input/37.2.pdf\n")
    toc = corpus / "output" / "37.2" / "toc.json"
    toc.write_text(json.dumps({"volume": 37, "issue": 2, "articles": []}))
    monkeypatch.setenv("HARBOUR_PIPELINE_CORPUS", str(corpus))
    lines = build_issue_files(toc)
    assert all(line.startswith("ok") for line in lines), lines
    assert fitz.open(toc.parent / "issue.pdf").page_count == 1


def test_the_shell_entry_point_fails_loudly(corpus):
    """split_issue.sh resolves through `corpus.py locate`; a missing store file exits non-zero with the hash."""
    import subprocess

    store_file(sha(PRINT)).unlink()
    corpus_py = Path(__file__).resolve().parents[1] / "lib" / "corpus.py"
    p = subprocess.run([sys.executable, str(corpus_py), "locate", str(corpus / "input" / "37.2.pdf")],
                       capture_output=True, text=True)
    assert p.returncode != 0 and sha(PRINT) in p.stderr


def test_a_manifest_line_needs_a_lowercase_hex_hash():
    good = "a" * 64
    assert parse_manifest(f"{good}  input/37.2.pdf\n") == {"input/37.2.pdf": good}
    for bad in ("A" * 64, "g" * 64, "a" * 63):
        with pytest.raises(ValueError, match=":1: not a"):
            parse_manifest(f"{bad}  input/37.2.pdf\n")

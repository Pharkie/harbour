"""Tests for scripts/pipeline/lib/corpus.py — where the corpus is.

IMPORTANT: These tests encode what the CORRECT behaviour should be, determined
by human judgement — NOT by observing what the code currently does. If a test
fails, the CODE is wrong, not the test. Fix the implementation, not the test.

The point of this module is that a laptop run is unchanged while a server-side
build can be handed its own directory, so both halves are asserted: the default
must still be the checkout's `private/`, and the environment must override it.

Run: pytest scripts/pipeline/tests/test_corpus.py -v
"""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.corpus import (  # noqa: E402
    CORPUS_ENV,
    corpus_root,
    default_root,
    input_dir,
    issue_dir,
    output_dir,
    registry_path,
)

PIPELINE_DIR = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    """Every test starts with the variable unset, whatever the shell had."""
    monkeypatch.delenv(CORPUS_ENV, raising=False)


class TestDefault:
    """Unset, nothing about a laptop run changes."""

    def test_the_default_is_the_checkouts_own_private_directory(self):
        assert default_root() == PIPELINE_DIR / "private"
        assert corpus_root() == PIPELINE_DIR / "private"

    def test_the_derived_directories_hang_off_it(self):
        assert input_dir() == PIPELINE_DIR / "private" / "input"
        assert output_dir() == PIPELINE_DIR / "private" / "output"
        assert registry_path() == PIPELINE_DIR / "private" / "authors.json"

    def test_an_issue_directory_is_named_by_volume_and_issue(self):
        assert issue_dir("37.2") == PIPELINE_DIR / "private" / "output" / "37.2"


class TestOverride:
    """Set, every path follows it — this is what a server-side build needs."""

    def test_the_environment_moves_the_whole_corpus(self, monkeypatch, tmp_path):
        monkeypatch.setenv(CORPUS_ENV, str(tmp_path))
        assert corpus_root() == tmp_path
        assert input_dir() == tmp_path / "input"
        assert output_dir() == tmp_path / "output"
        assert registry_path() == tmp_path / "authors.json"
        assert issue_dir("37.2") == tmp_path / "output" / "37.2"

    def test_it_is_read_per_call_and_not_frozen_at_import(self, monkeypatch, tmp_path):
        # 🛑 The reason these are functions. A module-level constant is evaluated
        # once at import, so a process that sets the variable afterwards — or a
        # second build in the same process — would silently use the first
        # corpus, and the failure would look like a missing file.
        assert corpus_root() == default_root()
        monkeypatch.setenv(CORPUS_ENV, str(tmp_path))
        assert corpus_root() == tmp_path

    def test_a_home_relative_path_is_expanded(self, monkeypatch):
        monkeypatch.setenv(CORPUS_ENV, "~/journal-corpus")
        assert corpus_root() == Path.home() / "journal-corpus"

    def test_an_empty_value_falls_back_rather_than_pointing_at_nothing(self, monkeypatch):
        # An unset variable and one set to "" arrive the same way from a shell
        # or a compose file; "" must not resolve the corpus to the process's
        # working directory.
        monkeypatch.setenv(CORPUS_ENV, "")
        assert corpus_root() == default_root()


class TestStagesUseIt:
    """The stages that used to hard-code the root now ask this module."""

    def test_no_stage_still_builds_a_path_out_of_the_word_private(self):
        """The guard that stops the hard-coded root coming back.

        🛑 It looks for the string "private" used as a PATH SEGMENT — an exact
        string constant in the syntax tree — rather than grepping the text. The
        first version grepped, and drowned in the usage examples inside every
        stage's docstring while still, correctly, finding two real ones I had
        missed (`pipe9_issue_files.py` and `split2_split_pdf.py`). Parsing
        instead means a docstring saying `private/input/37.2.pdf` is ignored,
        because that is one long string and not the segment `'private'`.
        """
        import ast

        offenders = []
        for path in sorted(PIPELINE_DIR.rglob("*.py")):
            if any(part in {".venv", "tests"} for part in path.parts):
                continue
            if path.name == "corpus.py":
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Constant) and node.value == "private":
                    offenders.append(f"{path.relative_to(PIPELINE_DIR)}:{node.lineno}")
        assert not offenders, (
            "these build a path out of 'private' instead of asking lib/corpus.py:\n"
            + "\n".join(offenders)
        )

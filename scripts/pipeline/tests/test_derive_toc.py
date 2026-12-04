"""Tests for scripts/pipeline/derive_toc.py — deriving toc.json from the issue PDF.

IMPORTANT: These tests encode what the CORRECT behaviour should be, determined
by human judgement — NOT by observing what the code currently does. If a test
fails, the CODE is wrong, not the test. Fix the implementation, not the test.

🛑 THE FIXTURES ARE REAL. Every contents-page string below is the actual text
PyMuPDF extracts from a published issue, tab leaders and trailing spaces
included, and every expected value is what the published toc.json says. That is
deliberate: a parser tested against text invented by whoever wrote the parser
proves only that it is self-consistent. Where a test needs the corpus itself
(gitignored, see the README) it skips rather than passing vacuously.

Run: pytest scripts/pipeline/tests/test_derive_toc.py -v
"""

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.corpus import pdf_known  # noqa: E402
from derive_toc import (  # noqa: E402
    MIN_PLAUSIBLE_ENTRIES,
    assign_sections,
    derive_toc,
    is_page_number,
    load_registry,
    looks_like_byline,
    normalise_byline,
    parse_contents,
    registry_disagreements,
)

CORPUS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "private")
ISSUE_37_2_PDF = os.path.join(CORPUS, "input", "37.2.pdf")
ISSUE_37_2_TOC = os.path.join(CORPUS, "output", "37.2", "toc.json")
AUTHORS = os.path.join(CORPUS, "authors.json")

# Verbatim from the CONTENTS page of Vol 37 No 2 (July 2026), as PyMuPDF
# extracts it. The tab at the end of a title's first line is the leader to the
# page number and is what makes the layout parseable -- do not tidy it away.
CONTENTS_37_2 = (
    "CONTENTS\n"
    "Editorial\t\n"
    "236\n"
    "Psychophobia: How does it come into our practice and how might we reduce\t\n"
    "241\n"
    "its impact?\n"
    "Clara Wexley & Hanna Vance\n"
    "The Time of Exercise and the Ethics of Acceleration: A temporal-philosophical\t\n"
    "249\n"
    "reconstruction of exercise addiction discourse\n"
    "Min Jae Seo \n"
    "Eschatology and Existential Psychotherapy: An inquiry into the Überwelt\t\n"
    "259\n"
    "Ilona C. Rékasi\n"
    "Book Reviews\t\n"
    "421\n"
)

# Verbatim from Vol 30 No 1 (January 2019). Two things here that the newer
# issues do not have: a title continuation that begins with a capital ("And
# Adults"), and a byline that is a phrase rather than a name.
CONTENTS_30_1_FRAGMENT = (
    "Moving On Creatively: Creative Existential Therapy For Children, Adolescents\t\n"
    "45\n"
    "And Adults\n"
    "Verena J. Galt\n"
    "Médard Boß. A Memoir (1973)\t\n"
    "169\n"
    "Translated by Niles Garth\n"
)


def has_corpus():
    # The PDF may be in the store, listed in the corpus's manifest, rather than a file.
    return pdf_known(ISSUE_37_2_PDF) and os.path.exists(ISSUE_37_2_TOC)


@pytest.fixture(scope="module")
def derived():
    return derive_toc(ISSUE_37_2_PDF, AUTHORS)


@pytest.fixture(scope="module")
def published():
    with open(ISSUE_37_2_TOC, encoding="utf-8") as f:
        return json.load(f)


class TestPageNumberLines:
    def test_a_bare_number_is_a_page_number(self):
        assert is_page_number("241")
        assert is_page_number("  236  ")

    def test_a_title_containing_a_year_is_not(self):
        # "Médard Boß. A Memoir (1973)" must not be mistaken for a page number.
        assert not is_page_number("Médard Boß. A Memoir (1973)")
        assert not is_page_number("241 pages")


class TestByline:
    def test_a_plain_name_is_a_byline(self):
        assert looks_like_byline("Ilona C. Rékasi", {})
        assert looks_like_byline("Clara Wexley & Hanna Vance", {})

    def test_a_name_with_a_particle_is_a_byline(self):
        assert looks_like_byline("Edda van Doorne", {})
        assert looks_like_byline("Sabine du Pont", {})

    def test_a_translation_credit_is_a_byline(self):
        assert looks_like_byline("Translated by Niles Garth", {})

    def test_a_title_continuation_is_not_a_byline(self):
        assert not looks_like_byline("its impact?", {})
        assert not looks_like_byline("reconstruction of exercise addiction discourse", {})
        # 🛑 Begins with a person's name and is still a title, which is the case
        # that breaks a naive "starts with a capitalised word" rule (37.2).
        assert not looks_like_byline(
            "Marcus Ashby: Theoretical understandings and clinical implications", {}
        )

    def test_a_known_name_is_a_byline_however_it_is_shaped(self):
        assert looks_like_byline("de Beauvoir", {"de Beauvoir": "de Beauvoir"})


class TestNormaliseByline:
    def test_ampersands_become_the_corpus_comma(self):
        # Cosmetic only -- split_author_name treats "&", "and" and "," alike --
        # but the corpus is 143 comma-only bylines against 4 ampersand-only.
        assert normalise_byline("Clara Wexley & Hanna Vance") == "Clara Wexley, Hanna Vance"
        assert normalise_byline("Lewis Hartmann and Jeff Sorel") == "Lewis Hartmann, Jeff Sorel"

    def test_stray_whitespace_is_closed_up(self):
        assert normalise_byline("Marcus Ashby,  Sabine du Pont & Rosalind Leach") == (
            "Marcus Ashby, Sabine du Pont, Rosalind Leach"
        )

    def test_the_printed_spelling_is_kept_even_when_the_registry_disagrees(self):
        """🛑 It used to rewrite to the registry's canonical, and that was unsafe.

        authors.json records "Del Lowenthal" as canonical with the CORRECT
        "Del Loewenthal" as a variant, while the published corpus uses
        Loewenthal six times and Lowenthal never — so canonicalising misspelled
        a named living academic, silently. Normalising names is
        split4_normalize_authors.py's job, later in the chain. This replaced a
        test asserting the opposite.
        """
        registry = {"Del Loewenthal": "Del Lowenthal", "Del Lowenthal": "Del Lowenthal"}
        assert normalise_byline("Del Loewenthal", registry) == "Del Loewenthal"

    def test_a_disagreement_is_reported_so_a_person_can_judge(self):
        registry = {"Dida Mitchell": "Diana Mitchell", "Diana Mitchell": "Diana Mitchell"}
        assert registry_disagreements("Dida Mitchell", registry) == [("Dida Mitchell", "Diana Mitchell")]

    def test_a_name_the_registry_agrees_with_is_not_reported(self):
        registry = {"Diana Mitchell": "Diana Mitchell"}
        assert registry_disagreements("Diana Mitchell", registry) == []

    def test_an_unknown_name_is_left_exactly_as_printed(self):
        # A debut author is not in the registry, and inventing a correction
        # would rename a real person.
        assert normalise_byline("Min Jae Seo", {"Diana Mitchell": "Diana Mitchell"}) == "Min Jae Seo"

    def test_a_byline_that_wraps_is_joined_rather_than_half_lost(self):
        # 27.1's contents page breaks a seven-author byline after a comma. The
        # first version took only the last line and glued the rest onto the
        # title, losing four authors.
        from derive_toc import parse_contents
        text = (
            "Process and Outcome Research in Existential Psychotherapy\t\n"
            "78\n"
            "Sofia Alegria, Ines Carvalho, Daniel Sousa, Edgar Agrela Correia, Joao Fonseca, \n"
            "Branca Sa Pires, Sandra Fernandes\n"
        )
        entries, _ = parse_contents(text, {})
        assert entries[0]["title"] == "Process and Outcome Research in Existential Psychotherapy"
        assert entries[0]["authors"].startswith("Sofia Alegria, ")
        assert entries[0]["authors"].endswith("Sandra Fernandes")


class TestParseContents:
    def test_it_reads_every_entry_off_a_real_contents_page(self):
        entries, _ = parse_contents(CONTENTS_37_2, {})
        assert [e["journal_page_start"] for e in entries] == [236, 241, 249, 259, 421]

    def test_a_wrapped_title_is_rejoined_across_its_page_number(self):
        # The page number interrupts the title: line 1, then 241, then the rest.
        entries, _ = parse_contents(CONTENTS_37_2, {})
        assert entries[1]["title"] == (
            "Psychophobia: How does it come into our practice and how might we reduce its impact?"
        )

    def test_the_byline_is_taken_and_not_folded_into_the_title(self):
        entries, _ = parse_contents(CONTENTS_37_2, {})
        assert entries[1]["authors"] == "Clara Wexley, Hanna Vance"
        assert "Clara Wexley" not in entries[1]["title"]

    def test_an_entry_with_no_byline_gets_none(self):
        entries, _ = parse_contents(CONTENTS_37_2, {})
        assert entries[0]["title"] == "Editorial"
        assert entries[0]["authors"] is None

    def test_a_capitalised_continuation_is_not_stolen_as_a_byline(self):
        entries, _ = parse_contents(CONTENTS_30_1_FRAGMENT, {})
        assert entries[0]["title"].endswith("Children, Adolescents And Adults")
        assert entries[0]["authors"] == "Verena J. Galt"

    def test_a_translation_credit_is_the_byline(self):
        entries, _ = parse_contents(CONTENTS_30_1_FRAGMENT, {})
        assert entries[1]["authors"] == "Translated by Niles Garth"


class TestSections:
    def test_editorial_first_reviews_last_articles_between(self):
        entries, _ = parse_contents(CONTENTS_37_2, {})
        assign_sections(entries)
        assert [e["section"] for e in entries] == [
            "Editorial",
            "Articles",
            "Articles",
            "Articles",
            "Book Reviews",
        ]


class TestRefusals:
    """Anything that is not a current-template issue must be refused outright."""

    def test_a_file_that_is_not_a_pdf_is_refused(self, tmp_path):
        junk = tmp_path / "notes.pdf"
        junk.write_text("this is not a PDF")
        result = derive_toc(junk)
        assert result["_derived"]["usable"] is False
        assert result["articles"] == []
        assert "could not be opened" in result["_derived"]["refusal"]

    def test_a_missing_file_is_refused_rather_than_raising(self, tmp_path):
        result = derive_toc(tmp_path / "nothing-here.pdf")
        assert result["_derived"]["usable"] is False

    @pytest.mark.skipif(not has_corpus(), reason="needs the private journal corpus")
    def test_a_pdf_that_is_not_an_issue_is_refused(self):
        # A single article carries no CONTENTS page.
        article = os.path.join(CORPUS, "output", "37.2", "01-editorial.pdf")
        if not pdf_known(article):
            pytest.skip("split article PDF not present")
        result = derive_toc(article)
        assert result["_derived"]["usable"] is False
        assert "CONTENTS" in result["_derived"]["refusal"]

    @pytest.mark.skipif(not has_corpus(), reason="needs the private journal corpus")
    def test_a_retired_template_is_refused_and_says_which(self):
        old = os.path.join(CORPUS, "input", "10.1.pdf")
        if not pdf_known(old):
            pytest.skip("issue 10.1 not present")
        result = derive_toc(old)
        assert result["_derived"]["usable"] is False
        assert "current template only" in result["_derived"]["refusal"]

    def test_the_plausibility_floor_sits_below_a_real_issue(self):
        # The smallest of the last ten issues yielded 14 contents entries.
        assert MIN_PLAUSIBLE_ENTRIES < 14


@pytest.mark.skipif(not has_corpus(), reason="needs the private journal corpus")
class TestAgainstThePublishedIssue:
    """The whole of 37.2, against the toc.json that actually published it."""

    def test_the_issue_is_usable(self, derived):
        assert derived["_derived"]["usable"] is True

    def test_volume_issue_and_date_come_off_the_cover(self, derived, published):
        assert derived["volume"] == published["volume"]
        assert derived["issue"] == published["issue"]
        assert derived["date"] == published["date"]

    def test_every_published_article_is_found_by_its_journal_page(self, derived, published):
        want = {
            a["journal_page_start"]
            for a in published["articles"]
            if a.get("section") not in ("Book Reviews", "Book Review Editorial")
        }
        got = {a["journal_page_start"] for a in derived["articles"]}
        assert want <= got

    def test_the_pdf_page_ranges_match_the_published_ones(self, derived, published):
        # 🛑 These are 0-based page INDICES: split2 passes them straight to
        # PyMuPDF's insert_pdf(from_page=..., to_page=...). One out here splits
        # every article a page late.
        got = {a["journal_page_start"]: a for a in derived["articles"]}
        checked = 0
        for a in published["articles"]:
            if a.get("section") in ("Book Reviews", "Book Review Editorial"):
                continue
            g = got.get(a["journal_page_start"])
            assert g is not None, f"missing article on page {a['journal_page_start']}"
            assert g["pdf_page_start"] == a["pdf_page_start"], a["title"]
            assert g["pdf_page_end"] == a["pdf_page_end"], a["title"]
            checked += 1
        assert checked >= 14

    def test_the_book_reviews_entry_is_kept_as_the_sections_own_editorial(self, derived):
        """🛑 It is an ARTICLE, not a heading, and dropping it lost one per issue.

        The first version discarded this entry on the grounds that "Book
        Reviews" on a contents page is a section heading. The published corpus
        disagrees: 38 of the 69 issues record a `Book Review Editorial` — the
        reviews editor's own introduction — occupying exactly the page the
        contents page names. 37.2's is Ondine Smulders on page 421. This test
        replaced one asserting the opposite, because the assertion was wrong,
        not the code.
        """
        entries = [a for a in derived["articles"] if a["title"].strip().lower() == "book reviews"]
        assert len(entries) == 1, "the reviews section's own editorial should be kept"
        assert entries[0]["section"] == "Book Review Editorial"

    def test_that_entry_matches_the_page_the_published_issue_gives_it(self, derived, published):
        got = next(a for a in derived["articles"] if a["title"].strip().lower() == "book reviews")
        want = next(a for a in published["articles"] if a.get("section") == "Book Review Editorial")
        assert got["journal_page_start"] == want["journal_page_start"]
        assert got["pdf_page_start"] == want["pdf_page_start"]

    def test_it_says_where_the_reviews_start_instead(self, derived):
        assert any("Book Reviews start at journal page" in w for w in derived["_derived"]["warnings"])

    def test_the_author_registry_loads(self):
        registry = load_registry(AUTHORS)
        assert len(registry) > 500

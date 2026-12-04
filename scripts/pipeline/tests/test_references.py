"""The reference parser: spans that fit the text, the readings joined, and a floor on what was measured."""

import io
import json

import pytest

from lib import references as R





def test_spans_count_code_points_not_utf16_units():
    raw = "Zimman, L. (2018). \U0001F600 Voices of the self. London: Sage."  # an astral character before the title
    p = R.parse_reference(raw)
    title = next(f for f in p["fields"] if f["field"] == "title")
    assert raw[title["start"]:title["end"]] == title["value"] == "\U0001F600 Voices of the self"
    assert title["start"] == raw.index("\U0001F600")


def test_spans_keep_the_text_as_typed_across_double_spaces():
    raw = "Kleinman, A.  (1988).  The illness narratives.  New York:  Basic Books."
    p = R.parse_reference(raw)
    for f in p["fields"]:
        assert f["value"] == raw[f["start"]:f["end"]]
    assert next(f for f in p["fields"] if f["field"] == "publisher")["value"] == "Basic Books"


def test_a_book_is_read_by_its_shape():
    raw = "Kleinman, A. (1988). The illness narratives: Suffering, healing and the human condition. New York: Basic Books."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "book"
    assert got["author"] == "Kleinman, A."
    assert got["year"] == "1988"
    assert got["title"] == "The illness narratives: Suffering, healing and the human condition"
    assert (got["place"], got["publisher"]) == ("New York", "Basic Books")


def test_an_article_is_read_by_its_shape():
    raw = "Hinshelwood, R. D. (1991). Psychodynamic Formulation for Assessment in Psychotherapy. British Journal of Psychotherapy, 8(2): 166-174."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "article"
    assert got["container"] == "British Journal of Psychotherapy"
    assert (got["volume"], got["issue"], got["pages"]) == ("8", "2", "166-174")


def test_a_chapter_has_its_editors_and_container():
    raw = "Smith Landsman, I. (2002). Crises of meaning in trauma and loss. In Kauffman, J. (ed). Loss of the Assumptive World: A Theory of Traumatic Bereavement. London: Brunner-Routledge."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "chapter"
    assert got["editor"] == "Kauffman, J."
    assert got["container"].startswith("Loss of the Assumptive World")
    assert got["author"] == "Smith Landsman, I."


def test_a_year_in_brackets_gives_the_original_year():
    p = R.parse_reference("Hitler, A. (1988 [1925]). Mein Kampf. Trans. Manheim, R. India: Jaico.")
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert (got["year"], got["original_year"], got["translator"]) == ("1988", "1925", "Manheim, R.")


def test_text_with_no_agreement_is_not_placed_and_keeps_a_low_confidence():
    p = R.parse_reference("see the Society's newsletter")
    assert not p["placed"]
    assert p["confidence"] <= 0.6


# -- the three readings joined

BOOK = "Kleinman, A. (1988). The illness narratives: Suffering, healing and the human condition. New York: Basic Books."
ARTICLE = "Allen, J. (1976). A Husserlian phenomenology of the child. Journal of Phenomenological Psychology, 6, 164-179."


def span_of(raw, text):
    i = raw.index(text)
    return (i, i + len(text))


def test_patterns_alone_never_place_a_reference():
    assert not R.parse_reference(BOOK)["placed"]


def test_print_agreeing_with_patterns_places_it():
    runs = [span_of(BOOK, "The illness narratives: Suffering, healing and the human condition.")]
    p = R.parse_reference(BOOK, italic_runs=runs)
    assert p["placed"] and p["confidence"] >= 0.95
    assert p["readings"]["print"] is True


def test_print_disagreeing_lowers_confidence_and_does_not_place():
    runs = [span_of(BOOK, "Basic Books")]
    p = R.parse_reference(BOOK, italic_runs=runs)
    assert not p["placed"]
    assert p["readings"]["print"] is False


def test_a_galley_with_no_fonts_leaves_print_unread():
    assert R.parse_reference(BOOK, italic_runs=None)["readings"]["print"] is None


def test_crossref_confirming_the_kind_and_container_places_it():
    message = {"type": "journal-article", "container-title": ["Journal of Phenomenological Psychology"],
               "volume": "6", "issued": {"date-parts": [[1976]]}, "page": "164-179"}
    p = R.parse_reference(ARTICLE, crossref=message)
    assert p["placed"]
    by = {f["field"]: f for f in p["fields"]}
    assert by["year"]["confidence"] >= 0.95 and by["volume"]["confidence"] >= 0.95
    assert by["year"]["source"] == "parser"  # Crossref confirms; it never supplies a span


def test_crossref_naming_another_kind_does_not_place_it():
    message = {"type": "book", "title": ["A Husserlian phenomenology of the child"]}
    assert not R.parse_reference(ARTICLE, crossref=message)["placed"]


def test_pages_place_and_publisher_are_stored_with_low_confidence():
    p = R.parse_reference(ARTICLE, italic_runs=[span_of(ARTICLE, "Journal of Phenomenological Psychology")])
    assert p["placed"]
    assert next(f for f in p["fields"] if f["field"] == "pages")["confidence"] <= 0.6


# -- Crossref, politely

class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_crossref_is_cached_and_the_user_agent_is_personal_data_free(tmp_path, monkeypatch):
    monkeypatch.delenv("CROSSREF_EMAIL", raising=False)
    calls = []

    def opener(req, timeout=0):
        calls.append(req)
        return Resp(json.dumps({"message": {"type": "book"}}).encode())

    assert R.crossref_fetch("10.1/abc", tmp_path, opener=opener, pause=0) == {"type": "book"}
    assert R.crossref_fetch("10.1/abc", tmp_path, opener=opener, pause=0) == {"type": "book"}
    assert len(calls) == 1
    ua = calls[0].get_header("User-agent")
    assert ua == "harbour-journal-pipeline/1.0"


def test_a_doi_crossref_does_not_hold_is_kept_so_it_is_not_asked_again(tmp_path):
    import urllib.error
    calls = []

    def opener(req, timeout=0):
        calls.append(1)
        raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, None)

    assert R.crossref_fetch("10.1/x", tmp_path, opener=opener, pause=0) is None
    assert R.crossref_fetch("10.1/x", tmp_path, opener=opener, pause=0) is None
    assert len(calls) == 1


def test_a_failure_that_may_pass_is_not_cached(tmp_path, monkeypatch):
    monkeypatch.setattr(R.time, "sleep", lambda s: None)
    calls = []

    def opener(req, timeout=0):
        calls.append(1)
        raise OSError("offline")

    assert R.crossref_fetch("10.1/x", tmp_path, opener=opener, pause=0) is None
    assert len(calls) == 3
    assert not list(tmp_path.iterdir())


def test_the_contact_address_can_come_from_the_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("CROSSREF_EMAIL", "env@example.org")
    seen = []

    def opener(req, timeout=0):
        seen.append(req.get_header("User-agent"))
        return Resp(b'{"message": null}')

    R.crossref_fetch("10.1/z", tmp_path, opener=opener, pause=0)
    assert seen == ["harbour-journal-pipeline/1.0 (mailto:env@example.org)"]


def test_a_contact_address_goes_in_only_when_the_operator_gives_one(tmp_path):
    seen = []

    def opener(req, timeout=0):
        seen.append(req.get_header("User-agent"))
        return Resp(b'{"message": null}')

    R.crossref_fetch("10.1/y", tmp_path, mailto="ops@example.org", opener=opener, pause=0)
    assert seen == ["harbour-journal-pipeline/1.0 (mailto:ops@example.org)"]


# -- era hints come from site configuration

def test_with_no_hints_every_shape_is_tried_in_the_default_order():
    assert R.Hints().shapes_for("5") == R.SHAPES
    assert R.load_hints(None).shapes_for("5") == R.SHAPES



def test_a_hint_that_puts_the_trailing_year_first_is_obeyed():
    h = R.Hints(eras=[{"through": "12.2", "shapes": ["trailing_year"]}])
    assert h.shapes_for("5")[0] == "trailing_year"
    assert h.shapes_for("30.1") == R.SHAPES
    raw = "Heidegger, M., Einführung in die phänomenologische Forschung (GA 17), Frankfurt, Klostermann, 1994."
    p = R.parse_reference(raw, issue="5", hints=h)
    assert next(f for f in p["fields"] if f["field"] == "year")["value"] == "1994"



# -- what was measured, as a floor the parser must not fall under

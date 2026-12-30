"""The reference parser: spans that fit the text, the readings joined, and a floor on what was measured."""

import io
import json

import pytest

from lib import references as R





def test_spans_count_code_points_not_utf16_units():
    raw = "Tollard, L. (2014). \U0001F600 Lamps of the quay. London: Sage."  # an astral character before the title
    p = R.parse_reference(raw)
    title = next(f for f in p["fields"] if f["field"] == "title")
    assert raw[title["start"]:title["end"]] == title["value"] == "\U0001F600 Lamps of the quay"
    assert title["start"] == raw.index("\U0001F600")


def test_spans_keep_the_text_as_typed_across_double_spaces():
    raw = "Orrin, A.  (1984).  The harbour ledgers.  New York:  Basic Books."
    p = R.parse_reference(raw)
    for f in p["fields"]:
        assert f["value"] == raw[f["start"]:f["end"]]
    assert next(f for f in p["fields"] if f["field"] == "publisher")["value"] == "Basic Books"


def test_a_book_is_read_by_its_shape():
    raw = "Orrin, A. (1984). The harbour ledgers: Mooring, salvage and the common purse. New York: Basic Books."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "book"
    assert got["author"] == "Orrin, A."
    assert got["year"] == "1984"
    assert got["title"] == "The harbour ledgers: Mooring, salvage and the common purse"
    assert (got["place"], got["publisher"]) == ("New York", "Basic Books")


def test_an_article_is_read_by_its_shape():
    raw = "Pennick, R. D. (1987). Tidal Bookkeeping for Pilots in Estuaries. British Journal of Pilotage, 8(2): 166-174."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "article"
    assert got["container"] == "British Journal of Pilotage"
    assert (got["volume"], got["issue"], got["pages"]) == ("8", "2", "166-174")


def test_a_chapter_has_its_editors_and_container():
    raw = "Reed Tarrant, I. (1998). Tables of depth in fog and rain. In Gorringe, J. (ed). Charts of the Submerged Bank: A Theory of Gradual Silting. London: Brunner-Routledge."
    p = R.parse_reference(raw)
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert p["kind"] == "chapter"
    assert got["editor"] == "Gorringe, J."
    assert got["container"].startswith("Charts of the Submerged Bank")
    assert got["author"] == "Reed Tarrant, I."


def test_a_year_in_brackets_gives_the_original_year():
    p = R.parse_reference("Valdorf, A. (1984 [1921]). Mein Hafen. Trans. Pockett, R. India: Jaico.")
    got = {f["field"]: f["value"] for f in p["fields"]}
    assert (got["year"], got["original_year"], got["translator"]) == ("1984", "1921", "Pockett, R.")


def test_text_with_no_agreement_is_not_placed_and_keeps_a_low_confidence():
    p = R.parse_reference("see the Society's newsletter")
    assert not p["placed"]
    assert p["confidence"] <= 0.6


# -- the three readings joined

BOOK = "Orrin, A. (1984). The harbour ledgers: Mooring, salvage and the common purse. New York: Basic Books."
ARTICLE = "Tarn, J. (1972). A Baltic taxonomy of the buoy. Journal of Coastal Taxonomy, 6, 164-179."


def span_of(raw, text):
    i = raw.index(text)
    return (i, i + len(text))


def test_a_loose_pattern_reading_alone_never_places_a_reference():
    assert not R.parse_reference(BOOK + " Original work published 1968.")["placed"]


def test_print_agreeing_with_patterns_places_it():
    runs = [span_of(BOOK, "The harbour ledgers: Mooring, salvage and the common purse.")]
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
    message = {"type": "journal-article", "container-title": ["Journal of Coastal Taxonomy"],
               "volume": "6", "issued": {"date-parts": [[1972]]}, "page": "164-179"}
    p = R.parse_reference(ARTICLE, crossref=message)
    assert p["placed"]
    by = {f["field"]: f for f in p["fields"]}
    assert by["year"]["confidence"] >= 0.95 and by["volume"]["confidence"] >= 0.95
    assert by["year"]["source"] == "parser"  # Crossref confirms; it never supplies a span


def test_crossref_naming_another_kind_does_not_place_it():
    message = {"type": "book", "title": ["A Baltic taxonomy of the buoy"]}
    assert not R.parse_reference(ARTICLE, crossref=message)["placed"]


def test_pages_place_and_publisher_are_stored_with_low_confidence():
    p = R.parse_reference(ARTICLE, italic_runs=[span_of(ARTICLE, "Journal of Coastal Taxonomy")])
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
    raw = "Brückner, M., Einführung in die nautische Forschung (GA 17), Frankfurt, Seemann, 1990."
    p = R.parse_reference(raw, issue="5", hints=h)
    assert next(f for f in p["fields"] if f["field"] == "year")["value"] == "1990"



# -- what was measured, as a floor the parser must not fall under


# -- faults a real archive showed, and print-led spans. Every reference here is invented. ----------

def _runs(raw, *phrases):
    return [(raw.index(t), raw.index(t) + len(t)) for t in phrases]


def _read(raw, *italic, **kw):
    p = R.parse_reference(raw, italic_runs=_runs(raw, *italic) if italic else None, **kw)
    for f in p["fields"]:
        assert f["value"] == raw[f["start"]:f["end"]]
    return p, {f["field"]: f["value"] for f in p["fields"]}


@pytest.mark.parametrize("raw,italic,title", [
    ("Corrie, R.D. (1956) The Tidal Gate. An Engineering Study in Silt and Shingle. London: Tavistock Publications.",
     "The Tidal Gate.", "The Tidal Gate. An Engineering Study in Silt and Shingle"),
    ("Penrose, Davis L. (1987) Quiet Signals. An introduction to semaphore practice London: Routledge",
     "Quiet Signals.", "Quiet Signals. An introduction to semaphore practice"),
    ("Fenn, R. (1979). The Building of Piers. Writings in Coastal Engineering NY: W.W. Norling & Co. Inc.",
     "The Building of Piers. Writings in Coastal Engineering",
     "The Building of Piers. Writings in Coastal Engineering"),
])
def test_a_subtitle_after_a_full_stop_is_part_of_the_title(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_an_unexplained_sentence_after_a_title_leaves_it_plain():
    raw = "Corbel, E. (1993) Tales of Re-floating. Eight stories of harbour salvage. London: Duckworth."
    p, _ = _read(raw, "Tales of Re-floating.")
    assert not p["placed"]


def test_a_paper_presented_at_a_conference_is_quoted_not_italic():
    raw = ("Maddern, D. (1987). Otto Lindqvist, Lighthouses, and the Bergen School. Paper presented at the "
           "International Symposium of Otto Lindqvist in Malmö on 12 June 1987.")
    p, got = _read(raw, "Otto Lindqvist, Lighthouses, and the Bergen School.")
    assert (p["kind"], got["title"]) == ("conference_paper", "Otto Lindqvist, Lighthouses, and the Bergen School")
    assert p["placed"] and "container" not in got


@pytest.mark.parametrize("raw,italic,title", [
    ("Brückner, M., Ebbe und Strömung, 9. Aufl., Pfullingen, Neske, 1986b.", "Ebbe und Strömung, 9.",
     "Ebbe und Strömung"),
    ("Hoad, R.G. and Winterton, E.I. (1979). Dredging: Practical and Historical Reviews, 2. London: Nautical Press Inc.",
     "Dredging: Practical and Historical Reviews, 2.", "Dredging: Practical and Historical Reviews"),
])
def test_an_edition_or_volume_number_is_not_in_the_title(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_a_page_on_the_web_is_not_a_book():
    raw = "Sprake, T. (2005). Why is the ferry fare 65? http://ferries.example.org/blog/fares/"
    p, _ = _read(raw)
    assert p["kind"] == "web_page"


def test_a_journal_name_that_runs_on_is_left_plain():
    raw = "Doe, J. (1986). A title. Jnl of Things Psycho Ther and so on Department, 4: 1-9."
    p, _ = _read(raw, "Jnl of Things")
    assert not p["placed"]


def test_print_settles_where_the_journal_name_starts():
    raw = ("Ridley, B. C. & Farrant, J. J. (2010). Why do harbour lights predict traffic? Multiple pathways "
           "through congestion. Journal of Harbour and Coastal Engineering. 106: 978-996.")
    p, got = _read(raw, "Journal of Harbour and Coastal Engineering.")
    assert p["placed"] and got["container"] == "Journal of Harbour and Coastal Engineering"
    assert got["title"] == "Why do harbour lights predict traffic? Multiple pathways through congestion"


def test_print_settles_the_book_of_a_chapter_cited_editors_last():
    raw = ("Lusby, P. (1998). 'Reading Fog'. In Headlands: Weather, Signals, and Pilotage, "
           "Dyce, N.K. and Marrable, J. (eds.). Bergen: University of Norland Press.")
    p, got = _read(raw, "Headlands: Weather, Signals, and Pilotage,")
    assert p["placed"] and p["kind"] == "chapter" and got["container"] == "Headlands: Weather, Signals, and Pilotage"


@pytest.mark.parametrize("raw,italic,title", [
    ("Brückner, M. (1923) Ebb and Flow, trans. J. Lathom and F. Osgood (1963) Oxford: Basil Blackwell.",
     "Ebb and Flow,", "Ebb and Flow"),
    ("Halvorsen S. (1851) The Voyage unto Dusk, Transl. Pardew W., Bergen, Norland Univ. Press, 1937.",
     "The Voyage unto Dusk,", "The Voyage unto Dusk"),
    ("Brill, D. A Scheme for the Stages of Estuarine Sedimentation. London: Routledge, 1973.",
     "A Scheme for the Stages of Estuarine Sedimentation.", "A Scheme for the Stages of Estuarine Sedimentation"),
])
def test_print_settles_where_a_books_title_ends(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_print_that_italicises_the_article_title_does_not_move_the_italic():
    raw = "Doe, J. (1999). Seasonal moorings revisited. Journal of Existential Things, 2: 38-48."
    p, got = _read(raw, "Seasonal moorings revisited.", hints=KNOWN)
    assert p["placed"] and p["kind"] == "article" and got["container"] == "Journal of Existential Things"


@pytest.mark.parametrize("raw,italic", [
    ("Brill, S.S. (2012). ‘It was so low it was dry’. American Harbour Association Convention. 4-7 August.",
     "American Harbour Association Convention."),
    ("Yelland, S (2005). ‘Working with shingle’. In the middle of spring we are in flood. In Garland, L. (ed.) "
     "When Water Enters the Lower Dock. London: Routledge. 163-174.", "When Water Enters the Lower Dock."),
    ("Buckler, J. (1986). Anchor Trouble: Seamanship and habit. London: Routledge.",
     "Anchor Trouble: Seamanship and habit. London: Routledge."),
    ("Wadham, J. (1990). ‘Resolv'd to Sail No More: Retirement. Journal of Studies on Shipping. 55: 685-691.",
     "Journal of Studies on Shipping."),
])
def test_a_doubtful_span_leaves_the_reference_plain(raw, italic):
    p, got = _read(raw, italic)
    assert not p["placed"] or ": Routledge" not in got.get("title", "") and p["kind"] == "book"


@pytest.mark.parametrize("raw,italic", [
    ("Tamblyn, D. (2017). Junctions of Canals. London & New York: Routledge.", "Junctions of Canals."),
    ("Keast, T.S. (1958). The Design of Floating Breakwaters. Chicago and London: University of Chicago Press.",
     "The Design of Floating Breakwaters."),
    ("Wendelstein, L. (1965). On Caulking. Ardley, G.E.M. and von Rohr, G.H. (eds). Oxford: Basil Blackwell.",
     "On Caulking."),
    ("Brandt, M. (1975). Practical Foundations of Pilotage. New York and London: Jason Arkwright.",
     "Practical Foundations of Pilotage."),
])
def test_an_imprint_of_two_cities_or_editors_after_the_title_is_no_doubt(raw, italic):
    p, _ = _read(raw, italic)
    assert p["placed"] and not p["doubts"]


def test_a_leading_article_print_left_roman_is_still_part_of_the_title():
    raw = "Lathom, J. (1971) An Estuarine Geography. Harmondsworth: Penguin"
    p, got = _read(raw, "Estuarine Geography.")
    assert p["placed"] and got["title"] == "An Estuarine Geography"


def test_a_place_run_into_the_title_is_never_italic():
    raw = "Battersby, M. (2019). Current and Shoal: Pathways to canalisation.Abingdon: Routledge."
    p, got = _read(raw, "Current and Shoal: Pathways to canalisation.Abingdon")
    assert not p["placed"] or got["title"].endswith("canalisation")


def test_an_in_before_the_journal_is_not_part_of_the_article_title():
    raw = "Addy, M. (2002). Towards a theory of moorings. In Existential Analysis, 19(3): 161-172."
    p, got = _read(raw, "Existential Analysis,")
    assert p["placed"] and got["title"] == "Towards a theory of moorings"


@pytest.mark.parametrize("raw,italic", [
    ("Halvorsen, S. (1976a). The Concept of Drift: A Deliberation on Seasonal Tides. Trans. R. Skelly, "
     "Princeton, NJ: Princeton University Press.", "The Concept of Drift: A Deliberation on Seasonal"),
    ("Hythe, E.T. (1996). Understanding Coastal Currents.Yarmouth: Intercultural Press.",
     "Understanding Coastal Currents.Yarmouth"),
])
def test_print_that_stops_short_or_runs_over_is_not_followed(raw, italic):
    p, got = _read(raw, italic)
    assert not p["placed"] or got["title"].endswith(("Tides", "Currents"))


def test_an_edition_after_a_title_is_not_in_it():
    raw = "Kelsall, R. (1990). Modern Methods in European Dredging. 2nd Ed. Bristol: Bristol University Press."
    p, got = _read(raw, "Modern Methods in European Dredging. 2nd Ed.")
    assert p["placed"] and got["title"] == "Modern Methods in European Dredging"


@pytest.mark.parametrize("raw,italic", [
    ("Stourton, A. (1999). 'A poor berth for those in transit': The case of Walter Pym. Existential Analysis, 12.1: 31-44.",
     "Existential Analysis,"),
    ("Mundy, S. (1992). The Routledge Guidebook to Ebb and Flow. London: Routledge.",
     "The Routledge Guidebook to Ebb and Flow."),
    ("Wiesenthal, B. (1983). Leuchttürme in Frankreich. Frankfurt a.M.: Seeverlag.", "Leuchttürme in Frankreich."),
    ("Jory, J. (2010). The Seamanship of Barnes. Doctoral dissertation. Duquesne University.", "The Seamanship of Barnes."),
])
def test_a_quotation_in_a_title_or_a_descriptor_after_it_is_no_doubt(raw, italic):
    p, _ = _read(raw, italic)
    assert p["placed"], p["doubts"]


@pytest.mark.parametrize("raw,italic,kind,field,value", [
    ("Shipley, J. (1995). Life inside lighthouses. In Rudge, J. & Cotter, M. (eds) (1995) The Double Hull: Buoyancy, London: Sage.",
     "The Double Hull: Buoyancy,", "chapter", "container", "The Double Hull: Buoyancy"),
    ("Arkell, H. (2005). Shrimping and the spring tide. Scientific American. February. https://example.org/shrimping [Accessed 2019.]",
     "Scientific American.", "article", "container", "Scientific American"),
    ("Voss, J. (2010). Floating docks: A meta-analysis. Journal of Marine and Coastal Surveying.",
     "Journal of Marine and Coastal Surveying.", "article", "container", "Journal of Marine and Coastal Surveying"),
    ("Morvan-Petit, M. (1993 [1941].) Géographie de la Navigation. Paris: Gallimard.",
     "Géographie de la Navigation.", "book", "title", "Géographie de la Navigation"),
])
def test_print_settles_more_places_a_span_can_stand(raw, italic, kind, field, value):
    p, got = _read(raw, italic)
    assert p["placed"] and (p["kind"], got[field]) == (kind, value), p["doubts"]


def test_print_is_found_across_a_page_break_with_a_running_head():
    raw = "Hollis, J. (1997). The Quest for the Sheltered Cove: Anchorage Theory and Seamanship. London: Routledge."
    head, tail = raw.split(" and Seamanship")
    fonts = R.PrintFonts.__new__(R.PrintFonts)
    words = [("Hollis, J. (1997).", False), (head.split("(1997). ")[1], True), ("A running head naming the article the page belongs to " * 2, False),
             ("188 Bulletin of the Guild", True), ("and Seamanship", True), (tail.lstrip(". "), False)]
    fonts.load([(R.alnum(w), it) for text, it in words for w in text.split()])
    assert [raw[s:e] for s, e in fonts.italic_runs(raw)] == ["The Quest for the Sheltered Cove: Anchorage Theory and Seamanship."]


@pytest.mark.parametrize("raw,italic", [
    ("Aldhelm, Thomas. Summa Navigationis, 1 & 8,1.", "Summa Navigationis,"),
    ("Aristobulus. De Navibus.", "De Navibus."),
    ("FICT. n.d. Ferries in Coastal Transit. https://example.org/. [Accessed 28 October 2014.]", "Ferries in Coastal Transit."),
    ("Rusk, L. (1969). 'Oh, Tide'. Bergen Music Album: RCA.", "Bergen"),
])
def test_an_author_read_as_the_title_or_a_quoted_work_read_as_a_book_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


@pytest.mark.parametrize("raw,italic,container", [
    ("Gaunt, R. (2002). Lindqvist on lighthouses. Inquiry: 49(3): 218-241.", "Inquiry:", "Inquiry"),
    ("Lavers, R. (1994) On rowing. The Journal of the Guild for Pilots 9.1", "The Journal of the Guild for Pilots 9.1",
     "The Journal of the Guild for Pilots"),
    ("Hampton, S. (1995) 'The lamp of the lightkeeper', in The New Harbour Review of Books, XLVI, number 7: 31-4.",
     "The New Harbour Review of Books, XLVI, number 7:", "The New Harbour Review of Books"),
    ("Morvan-Petit, M. (1960) The pilot's dealings with crews. In The Primacy of Navigation 96-158. Evanston: Northwestern University Press.",
     "The Primacy of Navigation 96-158.", "The Primacy of Navigation"),
])
def test_a_volume_number_pages_or_colon_after_a_name_is_not_in_italic(raw, italic, container):
    p, got = _read(raw, italic)
    assert p["placed"] and got["container"] == container, (got, p["doubts"])


def test_a_bare_vol_is_cut_off_a_title_and_ibid_is_not_a_book():
    raw = "Halvorsen, S. (1988). Concluding Unhurried Logbook: Vol. 1. Princeton: Princeton University Press."
    p, got = _read(raw, "Concluding Unhurried Logbook: Vol.")
    assert p["placed"] and got["title"] == "Concluding Unhurried Logbook"
    assert not _read("Ibid. (1986). Ibid. London: Sage.", "Ibid.")[0]["placed"]


@pytest.mark.parametrize("title", ["Coastal All Too Coastal Vol 1", "The Idle Bosun: Volume IV", "Seamanship. Volumes 1,2 & 3"])
def test_a_volume_number_at_the_end_of_a_title_is_not_in_italic(title):
    p, got = _read(f"Sarrault, J.-P. (1977). {title}. Chicago: University of Chicago Press.", f"{title}.")
    assert p["placed"] and got["title"] == title.split(" Vol")[0].rstrip(":.")


@pytest.mark.parametrize("raw,italic", [
    ("Mounts, R. (1998). Depth. In Tull, A. (ed) Hydrography: A Guide for Survey and Practice.Boston: Kluwer.", "Hydrography: A Guide for Survey and"),
    ("Skelly, R. (1976). 'Introduction' to Halvorsen's The Concept of Drift. Princeton: Princeton University Press.", "Princeton:"),
])
def test_a_name_that_stops_half_way_or_is_an_introduction_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


def test_a_run_of_years_after_a_books_title_is_part_of_it():
    raw = "Kersey, M. (1953). Ropes and Rigging and Other Papers: 1942–63. New York: Delacorte."
    assert _read(raw, "Ropes and Rigging and Other Papers: 1942–63.")[1]["title"] == "Ropes and Rigging and Other Papers: 1942–63"


@pytest.mark.parametrize("raw,italic", [
    ("Winstone, D.W. (1988). Foreword. In Millard, M. The Hands of the Harbour Clock. 2nd ed. Deal St Andrews, Kent: St Andrews Press.", "The Hands of the Harbour Clock."),
    ("Kedge, S. (1991) 'Themes', in Alder, W. (ed), The Facts about Fog, New York: Putnam Books", "The Facts about"),
])
def test_a_foreword_run_into_its_book_or_a_name_ending_on_a_preposition_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


@pytest.mark.parametrize("raw,italic", [
    ("Girton, A. (1981). Sketch of a Slipway. Hydrography and Psychological Research. Ed. by A. Girton. Pittsburg: Duquesne University Press.",
     "Sketch of a Slipway. Hydrography and Psychological Research."),
    ("Каролис, Р. (2001). Процесс навигации. Бирштонас [Karolis, R. (2001). Navigation Process: Coastal View. Vilnius]: REETA.",
     "Navigation Process: Coastal View."),
])
def test_a_paper_in_an_edited_book_or_a_translation_in_brackets_is_not_a_book_title(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


def test_print_that_stops_at_a_books_colon_does_not_cut_the_title():
    raw = "Pugh, R. (1995). Brückner: An Introduction. London: UCL Press."
    p, got = _read(raw, "Brückner:")
    assert p["placed"] and got["title"] == "Brückner: An Introduction"


def test_a_french_article_before_the_italic_words_belongs_to_the_title():
    raw = "Bor, G. (1942). Le Navigation mostu. Praha: Tamcovo knihkupectvi."
    p, got = _read(raw, "Navigation mostu.")
    assert p["placed"] and got["title"] == "Le Navigation mostu"


def _styled(raw, italic=None):
    """(italic words, quoted words) a placed reference would be set with."""
    runs = None if italic is None else [(raw.find(i), raw.find(i) + len(i)) for i in italic]
    p = R.parse_reference(raw, italic_runs=runs, hints=KNOWN)
    if not p["placed"]:
        return None
    f = {(x["field"], x["ordinal"]): x["value"] for x in p["fields"]}
    if p["kind"] in R.WHOLE_KINDS:
        return [v for (k, _), v in sorted(f.items()) if k == "title"], None
    return [f[("container", 0)]] if ("container", 0) in f else [], f.get(("title", 0))


@pytest.mark.parametrize("raw,italic,want", [
    # an article in a magazine, known only by its month
    ("Selwyn, L. (2002). Barnacles and the science of paint. National Geographic, Jan.", ["Barnacles and the science of paint."],
     (["National Geographic"], "Barnacles and the science of paint")),
    # the original-language title of a book is a whole work too
    ("Brosnan, S. (1963). Stories and Songs for Ferrymen. Quay Press. New York. Originally published as Contes et chansons pour passeurs. 1954, Les Editions du Quai. Paris. France.",
     ["Stories and Songs for Ferrymen."], (["Stories and Songs for Ferrymen", "Contes et chansons pour passeurs"], None)),
    # a thesis, however it is described
    ("Fitch, E. (2013). Fog and the Illusion of Distance: A navigational study. Unpublished doctoral dissertation. Santa Lucia, CA: Coastal Graduate School.",
     None, (["Fog and the Illusion of Distance: A navigational study"], None)),
    ("Tranter, M.A. (1992) A Survey of Ferry Timetables: A Pilot Study, MSc Dissertation, University of Surrey.", [],
     (["A Survey of Ferry Timetables: A Pilot Study"], None)),
    ("Burge, A. (2000). 'Rowing with others': A study of crews. PhD thesis, City University, London.", None,
     (["'Rowing with others': A study of crews"], None)),
    # dates that are part of a title
    ("Corrie, Ronald D. (1981) Wind, Water and Rope: The Making of a Harbourmaster. 1923-1957. London: Macmillan London.",
     ["Wind, Water and Rope: The Making of a Harbourmaster."], (["Wind, Water and Rope: The Making of a Harbourmaster. 1923-1957"], None)),
    # a book or paper in the plainest shape needs no print
    ("Maybrick, B. (1993). Confessions of a Lightkeeper. London: Phoenix.", None, (["Confessions of a Lightkeeper"], None)),
    ("Lomax, P. (1977). The Carpentry of Everyday Boats. New Jersey: Transaction, 1990.", None, (["The Carpentry of Everyday Boats"], None)),
    ("Ciardi, L. (1976). The slow history of driftwood in the long term. British Journal of Oceanography, 136, 413-420.", None,
     (["British Journal of Oceanography"], "The slow history of driftwood in the long term")),
    ("Millom, N. (1987a) Four views from the look-out. Changes 9:29-30", ["Four views from the look-out."],
     (["Changes"], "Four views from the look-out")),
    ("Marlow, M. (1996). Is ballast necessary? JSEA, 11(1): 86-102.", [], (["JSEA"], "Is ballast necessary?")),
    ("Dawlish, W. (2019). 'Stay away from sandbanks'. London Review of Books. (41): 12, 14 September 2019. 11-14.", ["London Review of Books."],
     (["London Review of Books"], "Stay away from sandbanks")),
    ("Marlow, M. (1992) 'Going Aground in Fog' in Coastal Pilotage Review, September, 1992.", ["Coastal Pilotage Review,"],
     (["Coastal Pilotage Review"], "Going Aground in Fog")),
    ("Aldrich, A. (1997). A concept of anchorage. In T. Curtis (ed). Steering Through Shallows. Oxted: Practical Seamanship Press.", None,
     (["Steering Through Shallows"], "A concept of anchorage")),
    # a chapter cited by author and year: only its title is marked
    ("Tregarth, C.(1973), Descriptive Analyses of Gull Behaviour, in Sandys(1973), pp.227-70.", ["Descriptive Analyses of Gull Behaviour,"],
     ([], "Descriptive Analyses of Gull Behaviour")),
    ("Brandt, M. (1990a [1958]). Drift, wind and mooring. In: Hollings 1990 [1986]: 71–92.", [], ([], "Drift, wind and mooring")),
])
def test_round_one_faults(raw, italic, want):
    assert _styled(raw, italic) == want


@pytest.mark.parametrize("raw,italic", [
    # a review: the book's title inside it cannot be marked
    ("Frewin, T. (1957) Book Review of R. D. Corrie (1956). The Tidal Gate. British Journal of Coastal Engineering, 34, 79-80.",
     ["British Journal of Coastal Engineering,"]),
    # a newspaper known only from its address
    ("Mansell, H. (2002). Pilot, pilot. http://www.theguardian.com/boats/2008/oct/11/2.", None),
    # a paper or a book inside the Standard Edition: the text does not say which
    ("Freud, S. (1913). Ropes and knots. In Standard Edition, Vol. 13. London: Hogarth Press.", None),
])
def test_what_the_text_cannot_settle_stays_plain(raw, italic):
    assert _styled(raw, italic) is None


def test_a_book_cited_through_the_standard_edition_has_both_italic():
    raw = "Freud, S. (1896). The Reading of Logbooks. In Standard Edition, Vol. 4. London: Hogarth Press."
    assert _styled(raw, ["The Reading of Logbooks.", "Standard Edition,"]) == (["The Reading of Logbooks", "Standard Edition"], None)


def test_a_volume_of_a_collected_edition_leaves_the_series_plain():
    raw = "Jarrow, C. G. (1962). The Practice of Pilotage. Vol 12 Collected Works of C.G. Jarrow. London: Routledge."
    assert _styled(raw, ["The Practice of Pilotage. Vol 12 Collected Works of C.G. Jarrow."]) == (["The Practice of Pilotage"], None)


KNOWN = R.hints_from(dict(
    journals=["British Journal of Oceanography", "Changes", "JSEA", "London Review of Books", "Coastal Pilotage Review",
              "Harbour Analysis", "Encounter", "Mast and Rigging", "Existential Analysis", "Journal of Existential Studies", "National Geographic", "Journal of Existential Things",
              "Proceedings of the National Institute of Pilots of the Coastal States of Norland"],
    places=["Oxted"], publishers=["Practical Seamanship Press", "Transaction", "Basic Books", "Sage", "Phoenix", "Prentice-Hall", "Houghton Mifflin", "Allyn and Bacon", "Delacorte", "E.P.U.", "Wiley"],
    standard_edition_books=["New introductory lectures on knot-tying", "The Reading of Logbooks"]))


def _marks(raw, italic=None, hints=KNOWN):
    """(italic words, quoted words or None) a placed reference is set with; None when it stays plain."""
    runs = None if italic is None else [(raw.find(i), raw.find(i) + len(i)) for i in italic]
    p = R.parse_reference(raw, italic_runs=runs, hints=hints)
    if not p["placed"]:
        return None
    f = {(x["field"], x["ordinal"]): x["value"] for x in p["fields"]}
    if p["kind"] in R.WHOLE_KINDS:
        return [v for (k, _), v in sorted(f.items()) if k == "title"], None
    return [f[("container", 0)]] if ("container", 0) in f else [], f.get(("title", 0))


@pytest.mark.parametrize("raw,italic,want", [
    # places and a publisher are not a journal
    ("Burge B.L. (1991). Practical Survey Methods for the Coastal Sciences. Boston-London-Singapore: Allyn and Bacon, p. 41 - 59.",
     None, (["Practical Survey Methods for the Coastal Sciences"], None)),
    # a journal, its volume and then the publisher: an article
    ("Dymond,N. (1992) Should We Speak of Inner and Outer Moorings? Harbour Analysis Vol 31, Sage, London.", None,
     (["Harbour Analysis"], "Should We Speak of Inner and Outer Moorings?")),
    # a town run into the title
    ("Shadwell, I.B.P. (1974) Practical Rowing Englewood Cliffs, New Jersey: Prentice-Hall.", None, (["Practical Rowing"], None)),
    # a comma inside the title
    ("Rudyard, C. (1947) Keel-Centred Design: Its Current Practice, Limitations and Theory, Boston: Houghton Mifflin.", None,
     (["Keel-Centred Design: Its Current Practice, Limitations and Theory"], None)),
    # a presentation note, a stray initial and an abbreviation stay outside the marks
    ("Romilly, R. (2008). Seamanship: Departure and homecoming (Presentation, 12 October, 2007). Existential Analysis, 21(1): 100-109.",
     ["Existential Analysis,"], (["Existential Analysis"], "Seamanship: Departure and homecoming")),
    ("Jessop, V.M. and Wickens, R.S. (2002) S. Foghorn note length conveys distance information. Proceedings of the National Institute of Pilots of the Coastal States of Norland (PNIP) May 23, vol. 103 no. 21 8293-8297",
     ["Proceedings of the National Institute of Pilots of the Coastal States of Norland (PNIP)"],
     (["Proceedings of the National Institute of Pilots of the Coastal States of Norland"], "Foghorn note length conveys distance information")),
    # a series after the book's name
    ("Wolsey, C. (2017) Seasonal silting. In Bhandal, D. (ed.) Oxford Textbook of Estuary Management, Oxford Textbooks in Management (Oxford, 2017).",
     ["Oxford Textbook of Estuary Management, Oxford Textbooks in Management"], (["Oxford Textbook of Estuary Management"], "Seasonal silting")),
    # a translated title in brackets is a title too
    ("Galvão, T. R. (1985). História do Navegantismo [History of Navigation]. São Paulo: E.P.U.",
     ["História do Navegantismo"], (["História do Navegantismo", "History of Navigation"], None)),
    # a volume number between a work's title and the volume's own
    ("Sarrault, J-P (1956). Manual of Coastal Rowing, Vol. 1. Theory of Practical Crews. Trans. Alan Shelford-Smith. London, 1972",
     ["Manual of Coastal Rowing, Vol. 1. Theory of Practical Crews."], (["Manual of Coastal Rowing", "Theory of Practical Crews"], None)),
    # a whole book by Freud inside the Standard Edition
    ("Freud, S. (1960 [1928/33]). New introductory lectures on knot-tying. In Strachey, J. (ed. & trans.) The Standard Edition of the Complete Psychological Works of Sigmund Freud. Vol. 18. London: Hogarth Press. 1-182.",
     ["The Standard Edition of the Complete Psychological Works of Sigmund Freud."],
     (["New introductory lectures on knot-tying", "The Standard Edition of the Complete Psychological Works of Sigmund Freud"], None)),
    # a description where a title would be
    ("Farrow, P. (2000). Interview in The Morning Times, March 14, 2000, 1.7.", ["The Morning Times,"], (["The Morning Times"], None)),
    ("Lubbock, A. (1988). Editorial, Existential Analysis. 7: 1.", ["Existential Analysis."], (["Existential Analysis"], None)),
])
def test_round_two_faults(raw, italic, want):
    assert _marks(raw, italic) == want


@pytest.mark.parametrize("raw,italic", [
    # "Vilnius" is where it was published, not a journal
    ("du Pré, S. (1993). Harbour supervision: a comparison. Coastal Rowing After the XX Century. Vilnius: pp.12-15", None),
    # several references run together
    ("Pocock, C. (1982) Measurement in coastal dredging. Mast and Rigging, 1: 101-123. Pytchley, Z. (1980) Currents and Coastlines. Cambridge, MA: MIT.",
     ["Mast and Rigging,"]),
    # a book's name inside an article's title cannot be marked
    ("Narbeth, V. (1955). On a novel called Shallows. Encounter. April: 73-76.", ["Encounter."]),
    # without print: a journal, a publisher or a place nothing else confirms
    ("Merriman, K.A. (1953) Practical Aspects of Ballast. General Shipping. Yearbook of the Society for Shipping Theory, 2:142-172.", None),
    ("Doe, J. (1986). A title here. Jnl of Unheard Things, 4: 1-9.", None),
    ("Doe, J. (1986). A title here. London: Nobody and Sons.", None),
])
def test_round_two_stays_plain(raw, italic):
    assert _marks(raw, italic) is None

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


def test_a_loose_pattern_reading_alone_never_places_a_reference():
    assert not R.parse_reference(BOOK + " Original work published 1972.")["placed"]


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


# -- faults read on the whole archive, 29 Dec 2026 (hbr-qfmy) and print-led spans ------------------

def _runs(raw, *phrases):
    return [(raw.index(t), raw.index(t) + len(t)) for t in phrases]


def _read(raw, *italic, **kw):
    p = R.parse_reference(raw, italic_runs=_runs(raw, *italic) if italic else None, **kw)
    for f in p["fields"]:
        assert f["value"] == raw[f["start"]:f["end"]]
    return p, {f["field"]: f["value"] for f in p["fields"]}


@pytest.mark.parametrize("raw,italic,title", [
    ("Laing, R.D. (1960) The Divided Self. An Existential Study in Sanity and Madness. London: Tavistock Publications.",
     "The Divided Self.", "The Divided Self. An Existential Study in Sanity and Madness"),
    ("Smith, Davis L. (1991) Hidden Conversations. An introduction to communicative analysis London: Routledge",
     "Hidden Conversations.", "Hidden Conversations. An introduction to communicative analysis"),
    ("May, R. (1983). The Discovery of Being. Writings in Existential Psychology NY: W.W. Norton & Co. Inc.",
     "The Discovery of Being. Writings in Existential Psychology",
     "The Discovery of Being. Writings in Existential Psychology"),
])
def test_a_subtitle_after_a_full_stop_is_part_of_the_title(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_an_unexplained_sentence_after_a_title_leaves_it_plain():
    raw = "Spinelli, E. (1997) Tales of Un-knowing. Eight stories of existential therapy. London: Duckworth."
    p, _ = _read(raw, "Tales of Un-knowing.")
    assert not p["placed"]


def test_a_paper_presented_at_a_conference_is_quoted_not_italic():
    raw = ("Kellner, D. (1991). Erich Fromm, Feminism, and the Frankfurt School. Paper presented at the "
           "International Symposium of Erich Fromm in Stuttgart on 31 May 1991.")
    p, got = _read(raw, "Erich Fromm, Feminism, and the Frankfurt School.")
    assert (p["kind"], got["title"]) == ("conference_paper", "Erich Fromm, Feminism, and the Frankfurt School")
    assert p["placed"] and "container" not in got


@pytest.mark.parametrize("raw,italic,title", [
    ("Heidegger, M., Identität und Differenz, 9. Aufl., Pfullingen, Neske, 1990b.", "Identität und Differenz, 9.",
     "Identität und Differenz"),
    ("Geen, R.G. and Donnerstein, E.I. (1983). Aggression: Theoretical and Empirical Reviews, 2. London: Academic Press Inc.",
     "Aggression: Theoretical and Empirical Reviews, 2.", "Aggression: Theoretical and Empirical Reviews"),
])
def test_an_edition_or_volume_number_is_not_in_the_title(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_a_page_on_the_web_is_not_a_book():
    raw = "Kastelle, T. (2009). Why is the retirement age 65? http://timkastelle.org/blog/retirement/"
    p, _ = _read(raw)
    assert p["kind"] == "web_page"


def test_a_journal_name_that_runs_on_is_left_plain():
    raw = "Doe, J. (1990). A title. Jnl of Things Psycho Ther and so on Department, 4: 1-9."
    p, _ = _read(raw, "Jnl of Things")
    assert not p["placed"]


def test_print_settles_where_the_journal_name_starts():
    raw = ("Solomon, B. C. & Jackson, J. J. (2014). Why do personality traits predict divorce? Multiple pathways "
           "through satisfaction. Journal of Personality and Social Psychology. 106: 978-996.")
    p, got = _read(raw, "Journal of Personality and Social Psychology.")
    assert p["placed"] and got["container"] == "Journal of Personality and Social Psychology"
    assert got["title"] == "Why do personality traits predict divorce? Multiple pathways through satisfaction"


def test_print_settles_the_book_of_a_chapter_cited_editors_last():
    raw = ("Yaeger, P. (2002). 'Consuming Trauma'. In Extremities: Trauma, Testimony, and Community, "
           "Miller, N.K. and Tougaw, J. (eds.). Urbana: University of Illinois Press.")
    p, got = _read(raw, "Extremities: Trauma, Testimony, and Community,")
    assert p["placed"] and p["kind"] == "chapter" and got["container"] == "Extremities: Trauma, Testimony, and Community"


@pytest.mark.parametrize("raw,italic,title", [
    ("Heidegger, M. (1927) Being and Time, trans. J. Macquarrie and F. Robinson (1967) Oxford: Basil Blackwell.",
     "Being and Time,", "Being and Time"),
    ("Kierkegaard S. (1855) The Sickness unto Death, Transl. Lowrie W., Princeton, Princeton Univ. Press, 1941.",
     "The Sickness unto Death,", "The Sickness unto Death"),
    ("Brown, D. A Model for the Levels of Concentrative Meditation. London: Routledge, 1977.",
     "A Model for the Levels of Concentrative Meditation.", "A Model for the Levels of Concentrative Meditation"),
])
def test_print_settles_where_a_books_title_ends(raw, italic, title):
    p, got = _read(raw, italic)
    assert p["placed"] and got["title"] == title


def test_print_that_italicises_the_article_title_does_not_move_the_italic():
    raw = "Doe, J. (2003). Ontological insecurity revisited. Journal of Existential Things, 2: 38-48."
    p, got = _read(raw, "Ontological insecurity revisited.", hints=KNOWN)
    assert p["placed"] and p["kind"] == "article" and got["container"] == "Journal of Existential Things"


@pytest.mark.parametrize("raw,italic", [
    ("Brown, S.S. (2016). ‘It is so old it is new’. American Psychological Association Convention. 4-7 August.",
     "American Psychological Association Convention."),
    ("Young, S (2009). ‘Working with bereavement’. In the midst of life we are in death. In Barnett, L. (ed.) "
     "When Death Enters the Therapeutic Space. London: Routledge. 163-174.", "When Death Enters the Therapeutic Space."),
    ("Butler, J. (1990). Gender Trouble: Feminism and identity. London: Routledge.",
     "Gender Trouble: Feminism and identity. London: Routledge."),
    ("Warner, J. (1994). ‘Resolv'd to Drink No More: Addiction. Journal of Studies on Alcohol. 55: 685-691.",
     "Journal of Studies on Alcohol."),
])
def test_a_doubtful_span_leaves_the_reference_plain(raw, italic):
    p, got = _read(raw, italic)
    assert not p["placed"] or ": Routledge" not in got.get("title", "") and p["kind"] == "book"


@pytest.mark.parametrize("raw,italic", [
    ("Turner, D. (2021). Intersections of Privilege. London & New York: Routledge.", "Intersections of Privilege."),
    ("Kuhn, T.S. (1962). The Structure of Scientific Revolutions. Chicago and London: University of Chicago Press.",
     "The Structure of Scientific Revolutions."),
    ("Wittgenstein, L. (1969). On Certainty. Anscombe, G.E.M. and von Wright, G.H. (eds). Oxford: Basil Blackwell.",
     "On Certainty."),
    ("Boss, M. (1979). Existential Foundations of Medicine. New York and London: Jason Aronson.",
     "Existential Foundations of Medicine."),
])
def test_an_imprint_of_two_cities_or_editors_after_the_title_is_no_doubt(raw, italic):
    p, _ = _read(raw, italic)
    assert p["placed"] and not p["doubts"]


def test_a_leading_article_print_left_roman_is_still_part_of_the_title():
    raw = "Macquarrie, J. (1975) An Existential Theology. Harmondsworth: Penguin"
    p, got = _read(raw, "Existential Theology.")
    assert p["placed"] and got["title"] == "An Existential Theology"


def test_a_place_run_into_the_title_is_never_italic():
    raw = "Bazzano, M. (2023). Subversion and Desire: Pathways to transindividuation.Abingdon: Routledge."
    p, got = _read(raw, "Subversion and Desire: Pathways to transindividuation.Abingdon")
    assert not p["placed"] or got["title"].endswith("transindividuation")


def test_an_in_before_the_journal_is_not_part_of_the_article_title():
    raw = "Adams, M. (2006). Towards a model of development. In Existential Analysis, 17(2): 261-280."
    p, got = _read(raw, "Existential Analysis,")
    assert p["placed"] and got["title"] == "Towards a model of development"


@pytest.mark.parametrize("raw,italic", [
    ("Kierkegaard, S. (1980a). The Concept of Anxiety: A Deliberation on Hereditary Sin. Trans. R. Thomte, "
     "Princeton, NJ: Princeton University Press.", "The Concept of Anxiety: A Deliberation on Hereditary"),
    ("Hall, E.T. (2000). Understanding Cultural Differences.Yarmouth: Intercultural Press.",
     "Understanding Cultural Differences.Yarmouth"),
])
def test_print_that_stops_short_or_runs_over_is_not_followed(raw, italic):
    p, got = _read(raw, italic)
    assert not p["placed"] or got["title"].endswith(("Sin", "Differences"))


def test_an_edition_after_a_title_is_not_in_it():
    raw = "Kearney, R. (1994). Modern Movements in European Philosophy. 2nd Ed. Manchester: Manchester University Press."
    p, got = _read(raw, "Modern Movements in European Philosophy. 2nd Ed.")
    assert p["placed"] and got["title"] == "Modern Movements in European Philosophy"


@pytest.mark.parametrize("raw,italic", [
    ("Stadlen, A. (2003). 'A poor model for those in training': The case of Thomas Szasz. Existential Analysis, 14.2: 213-244.",
     "Existential Analysis,"),
    ("Mulhall, S. (1996). The Routledge Guidebook to Being and Time. London: Routledge.",
     "The Routledge Guidebook to Being and Time."),
    ("Waldenfels, B. (1987). Phänomenologie in Frankreich. Frankfurt a.M.: Suhrkamp.", "Phänomenologie in Frankreich."),
    ("Jones, J. (2014). The Phenomenology of Barnes. Doctoral dissertation. Duquesne University.", "The Phenomenology of Barnes."),
])
def test_a_quotation_in_a_title_or_a_descriptor_after_it_is_no_doubt(raw, italic):
    p, _ = _read(raw, italic)
    assert p["placed"], p["doubts"]


@pytest.mark.parametrize("raw,italic,kind,field,value", [
    ("Shotter, J. (1999). Life inside mentalities. In Rowan, J. & Cooper, M. (eds) (1999) The Plural Self: Multiplicity, London: Sage.",
     "The Plural Self: Multiplicity,", "chapter", "container", "The Plural Self: Multiplicity"),
    ("Arkowitz, H. (2009). Lunacy and the full moon. Scientific American. February. https://example.org/lunacy [Accessed 2023.]",
     "Scientific American.", "article", "container", "Scientific American"),
    ("Vos, J. (2014). Existential therapies: A meta-analysis. Journal of Consulting and Clinical Psychology.",
     "Journal of Consulting and Clinical Psychology.", "article", "container", "Journal of Consulting and Clinical Psychology"),
    ("Merleau-Ponty, M. (1997 [1945].) Phénoménologie de la Perception. Paris: Gallimard.",
     "Phénoménologie de la Perception.", "book", "title", "Phénoménologie de la Perception"),
])
def test_print_settles_more_places_a_span_can_stand(raw, italic, kind, field, value):
    p, got = _read(raw, italic)
    assert p["placed"] and (p["kind"], got[field]) == (kind, value), p["doubts"]


def test_print_is_found_across_a_page_break_with_a_running_head():
    raw = "Holmes, J. (2001). The Search for the Secure Base: Attachment Theory and Psychotherapy. London: Routledge."
    head, tail = raw.split(" and Psychotherapy")
    fonts = R.PrintFonts.__new__(R.PrintFonts)
    words = [("Holmes, J. (2001).", False), (head.split("(2001). ")[1], True), ("A running head naming the article the page belongs to " * 2, False),
             ("188 Journal of the Society", True), ("and Psychotherapy", True), (tail.lstrip(". "), False)]
    fonts.load([(R.alnum(w), it) for text, it in words for w in text.split()])
    assert [raw[s:e] for s, e in fonts.italic_runs(raw)] == ["The Search for the Secure Base: Attachment Theory and Psychotherapy."]


@pytest.mark.parametrize("raw,italic", [
    ("Aquinas, Thomas. Summa Theologiae, 1 & 8,1.", "Summa Theologiae,"),
    ("Aristotle. De Anima.", "De Anima."),
    ("FIGT. n.d. Families in Global Transition. https://example.org/. [Accessed 28 October 2018.]", "Families in Global Transition."),
    ("Reed, L. (1973). 'Oh, Jim'. Berlin Music Album: RCA.", "Berlin"),
])
def test_an_author_read_as_the_title_or_a_quoted_work_read_as_a_book_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


@pytest.mark.parametrize("raw,italic,container", [
    ("Guy, R. (2006). Nietzsche on subjectivity. Inquiry: 49(3): 218-241.", "Inquiry:", "Inquiry"),
    ("Lahav, R. (1998) On dialogue. The Journal of the Society for Therapy 9.1", "The Journal of the Society for Therapy 9.1",
     "The Journal of the Society for Therapy"),
    ("Hampshire, S. (1999) 'The eye of the beholder', in The New York Review of Books, XLVI, number 18: 42-5.",
     "The New York Review of Books, XLVI, number 18:", "The New York Review of Books"),
    ("Merleau-Ponty, M. (1964) The child's relations with others. In The Primacy of Perception 96-158. Evanston: Northwestern University Press.",
     "The Primacy of Perception 96-158.", "The Primacy of Perception"),
])
def test_a_volume_number_pages_or_colon_after_a_name_is_not_in_italic(raw, italic, container):
    p, got = _read(raw, italic)
    assert p["placed"] and got["container"] == container, (got, p["doubts"])


def test_a_bare_vol_is_cut_off_a_title_and_ibid_is_not_a_book():
    raw = "Kierkegaard, S. (1992). Concluding Unscientific Postscript: Vol. 1. Princeton: Princeton University Press."
    p, got = _read(raw, "Concluding Unscientific Postscript: Vol.")
    assert p["placed"] and got["title"] == "Concluding Unscientific Postscript"
    assert not _read("Ibid. (1990). Ibid. London: Sage.", "Ibid.")[0]["placed"]


@pytest.mark.parametrize("title", ["Human All Too Human Vol 1", "The Family Idiot: Volume IV", "Philosophy. Volumes 1,2 & 3"])
def test_a_volume_number_at_the_end_of_a_title_is_not_in_italic(title):
    p, got = _read(f"Sartre, J.-P. (1981). {title}. Chicago: University of Chicago Press.", f"{title}.")
    assert p["placed"] and got["title"] == title.split(" Vol")[0].rstrip(":.")


@pytest.mark.parametrize("raw,italic", [
    ("Monti, R. (2002). Depth. In Tom, A. (ed) Phenomenology: A Guide for Research and Study.Boston: Kluwer.", "Phenomenology: A Guide for Research and"),
    ("Thomte, R. (1980). 'Introduction' to Kierkegaard's The Concept of Anxiety. Princeton: Princeton University Press.", "Princeton:"),
])
def test_a_name_that_stops_half_way_or_is_an_introduction_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


def test_a_run_of_years_after_a_books_title_is_part_of_it():
    raw = "Klein, M. (1957). Envy and Gratitude and Other Works: 1946–63. New York: Delacorte."
    assert _read(raw, "Envy and Gratitude and Other Works: 1946–63.")[1]["title"] == "Envy and Gratitude and Other Works: 1946–63"


@pytest.mark.parametrize("raw,italic", [
    ("Winnicott, D.W. (1992). Foreword. In Milner, M. The Hands of the Living God. 2nd ed. Bury St Edmunds, Suffolk: St Edmundsbury Press.", "The Hands of the Living God."),
    ("Kvale, S. (1995) 'Themes', in Anderson, W. (ed), The Truth about Truth, New York: Putnam Books", "The Truth about"),
])
def test_a_foreword_run_into_its_book_or_a_name_ending_on_a_preposition_is_left_plain(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


@pytest.mark.parametrize("raw,italic", [
    ("Giorgi, A. (1985). Sketch of a Method. Phenomenology and Psychological Research. Ed. by A. Giorgi. Pittsburg: Duquesne University Press.",
     "Sketch of a Method. Phenomenology and Psychological Research."),
    ("Кочюнас, Р. (2005). Процесс супервизии. Бирштонас [Kočiūnas, R. (2005). Supervision Process: Existential View. Vilnius]: REETA.",
     "Supervision Process: Existential View."),
])
def test_a_paper_in_an_edited_book_or_a_translation_in_brackets_is_not_a_book_title(raw, italic):
    assert not _read(raw, italic)[0]["placed"]


def test_print_that_stops_at_a_books_colon_does_not_cut_the_title():
    raw = "Polt, R. (1999). Heidegger: An Introduction. London: UCL Press."
    p, got = _read(raw, "Heidegger:")
    assert p["placed"] and got["title"] == "Heidegger: An Introduction"


def test_a_french_article_before_the_italic_words_belongs_to_the_title():
    raw = "Bon, G. (1946). Le Psychologie davu. Praha: Samcovo knihkupectvi."
    p, got = _read(raw, "Psychologie davu.")
    assert p["placed"] and got["title"] == "Le Psychologie davu"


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
    ("Simon, L. (2006). Genocide and the science of proof. National Geographic, Jan.", ["Genocide and the science of proof."],
     (["National Geographic"], "Genocide and the science of proof")),
    # the original-language title of a book is a whole work too
    ("Beckett, S. (1967). Stories and Texts for Nothing. Grove Press. New York. Originally published as Nouvelles et textes pour rien. 1958, Les Editions de Minuit. Paris. France.",
     ["Stories and Texts for Nothing."], (["Stories and Texts for Nothing", "Nouvelles et textes pour rien"], None)),
    # a thesis, however it is described
    ("Fisher, E. (2017). Anxiety and the Illusion of Self: A phenomenological study. Unpublished doctoral dissertation. Santa Barbara, CA: Pacific Graduate School.",
     None, (["Anxiety and the Illusion of Self: A phenomenological study"], None)),
    ("Taylor, M.A. (1996) An Evaluation of Youth Counselling: A Pilot Study, MSc Dissertation, University of Surrey.", [],
     (["An Evaluation of Youth Counselling: A Pilot Study"], None)),
    ("Berg, A. (2004). 'Being with others': A study of groups. PhD thesis, City University, London.", None,
     (["'Being with others': A study of groups"], None)),
    # dates that are part of a title
    ("Laing, Ronald D. (1985) Wisdom, Madness and Folly: The Making of a Psychiatrist. 1927-1957. London: Macmillan London.",
     ["Wisdom, Madness and Folly: The Making of a Psychiatrist."], (["Wisdom, Madness and Folly: The Making of a Psychiatrist. 1927-1957"], None)),
    # a book or paper in the plainest shape needs no print
    ("Magee, B. (1997). Confessions of a Philosopher. London: Phoenix.", None, (["Confessions of a Philosopher"], None)),
    ("Lomas, P. (1981). The Psychotherapy of Everyday Life. New Jersey: Transaction, 1994.", None, (["The Psychotherapy of Everyday Life"], None)),
    ("Ciompi, L. (1980). The natural history of schizophrenia in the long term. British Journal of Psychiatry, 136, 413-420.", None,
     (["British Journal of Psychiatry"], "The natural history of schizophrenia in the long term")),
    ("Mills, N. (1991a) Three views from the drop-in. Changes 9:29-30", ["Three views from the drop-in."],
     (["Changes"], "Three views from the drop-in")),
    ("Milton, M. (2000). Is therapy affirmative? JSEA, 11(1): 86-102.", [], (["JSEA"], "Is therapy affirmative?")),
    ("Davies, W. (2023). 'Stay away from politics'. London Review of Books. (45): 18, 21 September 2023. 11-14.", ["London Review of Books."],
     (["London Review of Books"], "Stay away from politics")),
    ("Milton, M. (1996) 'Coming Out in Therapy' in Counselling Psychology Review, September, 1996.", ["Counselling Psychology Review,"],
     (["Counselling Psychology Review"], "Coming Out in Therapy")),
    ("Aldous, A. (2001). A concept of progress. In T. Curnow (ed). Thinking Through Dialogue. Oxted: Practical Philosophy Press.", None,
     (["Thinking Through Dialogue"], "A concept of progress")),
    # a chapter cited by author and year: only its title is marked
    ("Trevarthen, C.(1977), Descriptive Analyses of Infant Behaviour, in Schaffer(1977), pp.227-70.", ["Descriptive Analyses of Infant Behaviour,"],
     ([], "Descriptive Analyses of Infant Behaviour")),
    ("Boss, M. (1994a [1962]). Anxiety, guilt and liberation. In: Hoeller 1994 [1990]: 71–92.", [], ([], "Anxiety, guilt and liberation")),
])
def test_round_one_faults(raw, italic, want):
    assert _styled(raw, italic) == want


@pytest.mark.parametrize("raw,italic", [
    # a review: the book's title inside it cannot be marked
    ("Freeman, T. (1961) Book Review of R. D. Laing (1960). The Divided Self. British Journal of Medical Psychology, 34, 79-80.",
     ["British Journal of Medical Psychology,"]),
    # a newspaper known only from its address
    ("Mantel, H. (2006). Author, author. http://www.theguardian.com/books/2008/sep/06/1.", None),
    # a paper or a book inside the Standard Edition: the text does not say which
    ("Freud, S. (1917). Mourning and melancholia. In Standard Edition, Vol. 14. London: Hogarth Press.", None),
])
def test_what_the_text_cannot_settle_stays_plain(raw, italic):
    assert _styled(raw, italic) is None


def test_a_book_cited_through_the_standard_edition_has_both_italic():
    raw = "Freud, S. (1900). The Interpretation of Dreams. In Standard Edition, Vol. 4. London: Hogarth Press."
    assert _styled(raw, ["The Interpretation of Dreams.", "Standard Edition,"]) == (["The Interpretation of Dreams", "Standard Edition"], None)


def test_a_volume_of_a_collected_edition_leaves_the_series_plain():
    raw = "Jung, C. G. (1966). The Practice of Psychotherapy. Vol 16 Collected Works of C.G. Jung. London: Routledge."
    assert _styled(raw, ["The Practice of Psychotherapy. Vol 16 Collected Works of C.G. Jung."]) == (["The Practice of Psychotherapy"], None)


KNOWN = R.hints_from(dict(
    journals=["British Journal of Psychiatry", "Changes", "JSEA", "London Review of Books", "Counselling Psychology Review",
              "Group Analysis", "Encounter", "Mind and Language", "Existential Analysis", "Journal of Existential Studies", "National Geographic", "Journal of Existential Things",
              "Proceedings of the National Academy of Sciences of the United States of America"],
    places=["Oxted"], publishers=["Practical Philosophy Press", "Transaction", "Basic Books", "Sage", "Phoenix", "Prentice-Hall", "Houghton Mifflin", "Allyn and Bacon", "Delacorte", "E.P.U.", "Wiley"],
    standard_edition_books=["New introductory lectures on psycho-analysis", "The Interpretation of Dreams"]))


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
    ("Berg B.L. (1995). Qualitative Research Methods for the Social Sciences. Boston-London-Singapore: Allyn and Bacon, p. 68 - 83.",
     None, (["Qualitative Research Methods for the Social Sciences"], None)),
    # a journal, its volume and then the publisher: an article
    ("Diamond,N. (1996) Can We Speak of Internal and External Reality? Group Analysis Vol 29, Sage, London.", None,
     (["Group Analysis"], "Can We Speak of Internal and External Reality?")),
    # a town run into the title
    ("Shaffer, I.B.P. (1978) Humanistic Psychology Englewood Cliffs, New Jersey: Prentice-Hall.", None, (["Humanistic Psychology"], None)),
    # a comma inside the title
    ("Rogers, C. (1951) Client-Centred Therapy: Its Current Practice, Implications and Theory, Boston: Houghton Mifflin.", None,
     (["Client-Centred Therapy: Its Current Practice, Implications and Theory"], None)),
    # a presentation note, a stray initial and an abbreviation stay outside the marks
    ("Romanyshyn, R. (2012). Technology: Alienation and homecoming (Presentation, 19 November, 2011). Existential Analysis, 23(2): 200-211.",
     ["Existential Analysis,"], (["Existential Analysis"], "Technology: Alienation and homecoming")),
    ("Janik, V.M. and Welles, R.S. (2006) S. Signature whistle shape conveys identity information. Proceedings of the National Academy of Sciences of the United States of America (PNAS) May 23, vol. 103 no. 21 8293-8297",
     ["Proceedings of the National Academy of Sciences of the United States of America (PNAS)"],
     (["Proceedings of the National Academy of Sciences of the United States of America"], "Signature whistle shape conveys identity information")),
    # a series after the book's name
    ("Watson, C. (2021) Cultural bereavement. In Bhugra, D. (ed.) Oxford Textbook of Migrant Psychiatry, Oxford Textbooks in Psychiatry (Oxford, 2021).",
     ["Oxford Textbook of Migrant Psychiatry, Oxford Textbooks in Psychiatry"], (["Oxford Textbook of Migrant Psychiatry"], "Cultural bereavement")),
    # a translated title in brackets is a title too
    ("Gilles, T. R. (1989). História do Existencialismo [History of Existentialism]. São Paulo: E.P.U.",
     ["História do Existencialismo"], (["História do Existencialismo", "History of Existentialism"], None)),
    # a volume number between a work's title and the volume's own
    ("Sartre, J-P (1960). Critique of Dialectical Reason, Vol. 1. Theory of Practical Ensembles. Trans. Alan Sheridan-Smith. London, 1976",
     ["Critique of Dialectical Reason, Vol. 1. Theory of Practical Ensembles."], (["Critique of Dialectical Reason", "Theory of Practical Ensembles"], None)),
    # a whole book by Freud inside the Standard Edition
    ("Freud, S. (1964 [1932/33]). New introductory lectures on psycho-analysis. In Strachey, J. (ed. & trans.) The Standard Edition of the Complete Psychological Works of Sigmund Freud. Vol. 18. London: Hogarth Press. 1-182.",
     ["The Standard Edition of the Complete Psychological Works of Sigmund Freud."],
     (["New introductory lectures on psycho-analysis", "The Standard Edition of the Complete Psychological Works of Sigmund Freud"], None)),
    # a description where a title would be
    ("Farrard, P. (2004). Interview in The Sunday Times, December 5, 2004, 1.3.", ["The Sunday Times,"], (["The Sunday Times"], None)),
    ("Lemma, A. (1992). Editorial, Existential Analysis. 3: 1.", ["Existential Analysis."], (["Existential Analysis"], None)),
])
def test_round_two_faults(raw, italic, want):
    assert _marks(raw, italic) == want


@pytest.mark.parametrize("raw,italic", [
    # "Vilnius" is where it was published, not a journal
    ("du Plock, S. (1997). Clinical supervision: a comparison. Humanistic Psychology Towards the XXI Century. Vilnius: pp.49-51", None),
    # several references run together
    ("Peacocke, C. (1986) Explanation in computational psychology. Mind and Language, 1: 101-123. Pylyshyn, Z. (1984) Computation and Cognition. Cambridge, MA: MIT.",
     ["Mind and Language,"]),
    # a book's name inside an article's title cannot be marked
    ("Nabokov, V. (1959). On a book entitled Lolita. Encounter. April: 73-76.", ["Encounter."]),
    # without print: a journal, a publisher or a place nothing else confirms
    ("Menninger, K.A. (1957) Psychological Aspects of Stress. General Systems. Yearbook of the Society for Systems Theory, 2:142-172.", None),
    ("Doe, J. (1990). A title here. Jnl of Unheard Things, 4: 1-9.", None),
    ("Doe, J. (1990). A title here. London: Nobody and Sons.", None),
])
def test_round_two_stays_plain(raw, italic):
    assert _marks(raw, italic) is None

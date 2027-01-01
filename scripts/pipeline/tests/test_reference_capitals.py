"""One capitals style for reference lists (docs/journal-references.md §9). Every title here is invented."""

import collections

from lib import reference_capitals as C


def lexicon(**kw):
    words = "the of and a in on for study garden walking therapy practice new guide short river history being nothing lamp year old walk why".split()
    lower = collections.Counter({w: 50 for w in words})
    return C.Lexicon(dictionary=frozenset(words), lower=lower, **kw)


def test_whole_work_takes_headline_case():
    got = C.style_title("a short guide to walking: the river and the lamp", "headline", lexicon(), C.Decisions())
    assert got.text == "A Short Guide to Walking: The River and the Lamp"


def test_part_takes_sentence_case_and_keeps_acronyms_and_quoted_titles():
    got = C.style_title("The Practice of Walking: A Study of HIV and 'The Long River'", "sentence", lexicon(), C.Decisions())
    assert got.text == "The practice of walking: a study of HIV and 'The Long River'"


def test_a_word_that_may_be_a_name_leaves_the_title_as_typed():
    got = C.style_title("Walking in Marwick", "sentence", lexicon(), C.Decisions())
    assert got.text == "Walking in Marwick"
    assert "Marwick" in got.reason


def test_a_title_in_another_language_keeps_its_own_capitals():
    got = C.style_title("Über den Garten und die Lampe", "headline", lexicon(), C.Decisions())
    assert got.text == "Über den Garten und die Lampe"
    assert got.reason is None


def test_a_settled_title_may_change_capitals_only():
    decisions = C.Decisions(titles={"Walking In Marwick": {"sentence": "Walking in Marwick"}})
    assert C.style_title("Walking In Marwick", "sentence", lexicon(), decisions).text == "Walking in Marwick"


def test_a_book_named_in_a_part_title_is_left_to_its_own_case():
    ref = {
        "placed": True,
        "kind": "article",
        "fields": [
            {"field": "title", "ordinal": 0, "start": 0, "end": 30, "value": "Walking In The Lamp And Garden"},
            {"field": "container", "ordinal": 1, "start": 11, "end": 19, "value": "The Lamp"},
        ],
    }
    title = next(r for f, case, r in C.style_reference(ref, lexicon(), C.Decisions()) if f["field"] == "title")
    assert title.text == "Walking in The Lamp and garden"


def headline(title, **kw):
    return C.style_title(title, "headline", lexicon(**kw), C.Decisions()).text


def test_a_minor_word_after_a_dash_stays_small_and_an_article_opens_a_subtitle():
    assert headline("The Lamp – And its River") == "The Lamp – and Its River"
    assert headline("The Lamp – a Study of the River") == "The Lamp – A Study of the River"


def test_a_minor_word_after_an_abbreviation_stays_small():
    assert headline("Phil. Of History") == "Phil. of History"
    assert headline("The Lamp. a Study") == "The Lamp. A Study"


def test_both_parts_of_a_joined_word_take_a_capital_but_a_minor_word_inside_does_not():
    assert headline("River-walking practice") == "River-Walking Practice"
    assert headline("River-To-Garden walking") == "River-to-Garden Walking"
    assert headline("walking for 18- to 24-year-old practice") == "Walking for 18- to 24-Year-Old Practice"


def test_the_last_word_takes_a_capital():
    assert headline("a garden to walk in") == "A Garden to Walk In"


def test_a_word_broken_by_a_space_leaves_the_title_as_typed():
    got = C.style_title("the history of P hilosophy", "headline", lexicon(), C.Decisions())
    assert (got.text, got.reason) == ("the history of P hilosophy", "a word is broken: P hilosophy")


def test_one_word_no_english_title_has_shows_another_language():
    assert headline("Vara och tid") == "Vara och tid"
    assert C.style_title("Lamp und River", "sentence", lexicon(), C.Decisions()).text == "Lamp und River"


def test_a_part_is_lower_case_after_a_dash_and_takes_a_capital_after_a_question_mark():
    def part(title):
        return C.style_title(title, "sentence", lexicon(), C.Decisions()).text

    assert part("The Lamp – Therapy and Practice") == "The lamp – therapy and practice"
    assert part("Why the Lamp? a New Study") == "Why the lamp? A new study"


def test_an_everyday_word_beside_a_name_is_reported_until_the_pair_is_settled():
    lex = lexicon(surnames=frozenset({"marwick"}))
    common = frozenset({"river"})
    got = C.style_title("Walking by Marwick River", "sentence", lex, C.Decisions(common=common, proper=frozenset({"marwick"})))
    assert got.text == "Walking by Marwick River" and "River" in got.reason
    settled = C.Decisions(common=common, proper=frozenset({"marwick"}), pairs=frozenset({"marwick river"}))
    assert C.style_title("Walking by Marwick River", "sentence", lex, settled).text == "Walking by Marwick river"

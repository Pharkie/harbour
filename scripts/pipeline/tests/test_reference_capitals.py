"""One capitals style for reference lists (docs/journal-references.md §9). Every title here is invented."""

import collections

from lib import reference_capitals as C


def lexicon(**kw):
    words = "the of and a in on for study garden walking therapy practice new guide short river history being nothing lamp".split()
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

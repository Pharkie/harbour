"""Tests for html_pipeline/correct_print_words.py: putting print's words back.

IMPORTANT: These tests encode what the CORRECT behaviour should be, determined
by human judgement — NOT by observing what the code currently does. If a test
fails, the CODE is wrong, not the test.

The four substitutions are ones readers confirmed against print (11 Nov 2026):
the web text had changed the printed word, twice reversing the meaning. The
sentences around them are made up.

Run: pytest scripts/pipeline/tests/test_correct_print_words.py -v
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib.journal_identity import PUBLISHER  # noqa: E402
from html_pipeline.correct_print_words import (  # noqa: E402
    Line,
    agree,
    kept_online,
    manual_edit,
    apply_edits,
    build_stream,
    classify,
    classify_like,
    correct,
    pair_edits,
    parse_web,
    propose,
    protected_reason,
    text_rows,
    words_in_two_articles,
    review_note,
    stream_from_text,
)

BEFORE = "We open the case with a long sentence so that the words agree for a while before"
AFTER = "and then the sentence runs on for some time after that so it agrees again at the end."


def galley(middle: str) -> str:
    return f"<p>{BEFORE} {middle} {AFTER}</p>\n"


def fix(web: str, print_text: str, kind: str = "galley"):
    out, edits, declined = correct(web, kind, stream_from_text(print_text))
    return out, edits, declined


# ── The reader-confirmed faults ─────────────────────────────────────────────


def test_could_only_foresee_becomes_could_not_foresee():
    out, edits, _ = fix(galley("in ways that they could only foresee"),
                        f"{BEFORE} in ways that they could not foresee {AFTER}")
    assert out == galley("in ways that they could not foresee")
    assert [(e.kind, e.old, e.new) for e in edits] == [("substitute", "only", "not")]


def test_interpreted_becomes_exercised():
    out, _, _ = fix(galley("power is interpreted rather than possessed"),
                    f"{BEFORE} power is exercised rather than possessed {AFTER}")
    assert out == galley("power is exercised rather than possessed")


def test_causal_becomes_acausal():
    # "acausal" is in no dictionary; the run knows it from the journal's own
    # web text, where it occurs elsewhere.
    web = galley("a causal connecting principle of meaning")
    pr = stream_from_text(f"{BEFORE} an acausal connecting principle of meaning {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"acausal"}))
    # Both words differ; print's pair replaces the web's pair.
    assert apply_edits(web, edits) == galley("an acausal connecting principle of meaning")


def test_an_unknown_print_word_that_reads_as_the_web_words_next_to_a_change_is_left():
    # Unknown, "acausal" could be "a causal" run together; with "an" inserted
    # beside it, neither reading is sure, so nothing changes.
    web = galley("a causal connecting principle of meaning")
    out, edits, declined = fix(web, f"{BEFORE} an acausal connecting principle of meaning {AFTER}")
    assert out == web
    assert [d.reason for d in declined] == ["print-run-together"]


def test_dropped_clause_is_restored():
    out, edits, _ = fix(galley("they say that work of this kind helps anyone"),
                        f"{BEFORE} they say that there is no evidence that work of this kind helps anyone {AFTER}")
    assert out == galley("they say that there is no evidence that work of this kind helps anyone")
    assert edits[0].kind == "insert"


def test_a_word_print_lacks_is_dropped():
    out, edits, _ = fix(galley("the client was really very angry with me"),
                        f"{BEFORE} the client was very angry with me {AFTER}")
    assert out == galley("the client was very angry with me")
    assert edits[0].kind == "delete"


def test_a_dropped_article_is_restored_and_is_not_a_list_marker():
    out, _, _ = fix(galley("although we experience continuity of self in time"),
                    f"{BEFORE} although we experience a continuity of self in time {AFTER}")
    assert out == galley("although we experience a continuity of self in time")


def test_a_list_marker_print_sets_between_items_is_not_inserted():
    web = f"<ul><li>{BEFORE} the first point</li><li>the second point {AFTER}</li></ul>"
    out, edits, declined = fix(web, f"{BEFORE} the first point ii the second point {AFTER}")
    assert out == web and edits == []
    assert [d.reason for d in declined] == ["list-marker"]


def test_galley_and_jats_change_together_even_where_their_order_differs():
    # The JATS keeps the author's bio after the body; print and the galley
    # have it first. The JATS alignment cannot place the change, so it is
    # carried over by its anchor words.
    bio = "Dr Smith teaches theological education and ministerial information training courses at a college"
    bio_print = bio.replace("information", "formation")
    body = f"{BEFORE} and so on {AFTER}"
    g = f"<p>{bio}</p><p>{body}</p>"
    j = f"<article><body><p>{body}</p></body><back><bio><p>{bio}</p></bio></back></article>"
    pr = stream_from_text(f"{bio_print} {body}")
    g_web, j_web = parse_web(g, "galley"), parse_web(j, "jats")
    g_edits, _ = propose(g_web, pr)
    j_edits, _ = propose(j_web, pr)
    assert len(g_edits) == 1 and j_edits == []
    g_keep, j_keep, dropped = pair_edits(g_edits, j_edits, g_web, j_web)
    assert dropped == []
    assert "ministerial formation training" in apply_edits(g, g_keep)
    assert "ministerial formation training" in apply_edits(j, j_keep)


# ── Hyphenation at line ends ────────────────────────────────────────────────


def test_line_end_hyphen_is_joined_and_is_no_difference():
    out, edits, _ = fix(galley("an existential reading of the case"),
                        f"{BEFORE} an exis-\ntential reading of the case {AFTER}")
    assert edits == []
    assert out == galley("an existential reading of the case")


def test_a_joined_word_that_differs_is_written_without_the_line_hyphen():
    out, _, _ = fix(galley("the therapist was disorienting the client"),
                    f"{BEFORE} the therapist was disorien-\ntating the client {AFTER}")
    assert out == galley("the therapist was disorientating the client")


def test_a_joined_compound_keeps_the_web_texts_spelling():
    # "self-" ends a line; the web text's own "self-deception" is the spelling.
    out, _, _ = fix(galley("a kind of self-deception and an evasion, self-deception again"),
                    f"{BEFORE} a form of self-\ndeception and an evasion, self-deception again {AFTER}")
    assert out == galley("a form of self-deception and an evasion, self-deception again")


def test_a_capital_after_a_line_end_hyphen_keeps_the_hyphen():
    out, edits, _ = fix(galley("as Merleau-Ponty wrote in his late work"),
                        f"{BEFORE} as Merleau-\nPonty wrote in his late work {AFTER}")
    assert edits == []
    assert out == galley("as Merleau-Ponty wrote in his late work")


def test_a_suspended_hyphen_at_a_line_end_is_not_joined_into_a_new_word():
    web = galley("both French- and German-speaking institutes")
    out, edits, declined = fix(web, f"{BEFORE} both French-\nand German-speaking institutes {AFTER}")
    # Print's "Frenchand" reads as the web's two words.
    assert out == web and edits == []


def test_a_word_the_web_text_split_is_rejoined_when_it_is_a_known_word():
    web = galley("a sense of enfeeble ment in old age")
    pr = stream_from_text(f"{BEFORE} a sense of enfeeblement in old age {AFTER}")
    edits, declined = propose(parse_web(web, "galley"), pr, frozenset({"enfeeblement"}))
    assert [(e.old, e.new) for e in edits] == [("enfeeble ment", "enfeeblement")]
    edits, declined = propose(parse_web(web, "galley"), pr)
    assert edits == []


def test_print_joining_words_into_no_word_is_declined():
    web = galley("the role of the client in therapy is")
    pr = stream_from_text(f"{BEFORE} the role of the clientin therapy is {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"client", "in"}))
    assert edits == []


# ── Word-era text layer: spaces lost and found ──────────────────────────────


def test_print_words_run_together_are_read_as_the_web_words():
    # The Word-era text layer loses spaces: "foritself", "inthe".
    web = galley("being for itself is not in the world as a thing")
    out, edits, declined = fix(web, f"{BEFORE} being foritself is not inthe world as a thing {AFTER}")
    assert out == web and edits == [] and declined == []


def test_a_run_together_word_beside_a_real_change_is_split_in_the_change():
    # "inthe" reads as "in the"; the real change next to it ("room" ->
    # "rooms") is three words on, so it is made, and the web's words stay.
    web = galley("she sat in the quiet room for an hour")
    out, edits, _ = fix(web, f"{BEFORE} she sat inthe quiet rooms for an hour {AFTER}")
    assert [(e.old, e.new) for e in edits] == [("room", "rooms")]
    assert out == galley("she sat in the quiet rooms for an hour")


def test_three_words_run_together_are_split():
    web = galley("making and keeping promises is hard")
    out, edits, declined = fix(web, f"{BEFORE} makingandkeeping promises is hard {AFTER}")
    assert out == web and edits == [] and declined == []


def test_a_split_print_word_inside_a_change_is_declined_not_written_joined():
    web = galley("he went in the house and sat down")
    out, edits, declined = fix(web, f"{BEFORE} he ran inthe house and sat down {AFTER}")
    assert out == web and edits == []
    assert [d.reason for d in declined] == ["print-run-together"]


def test_a_print_word_that_is_a_word_is_never_split():
    # "into" is a word: print's reading stands, as before.
    web = galley("she walked in to the room and sat down")
    pr = stream_from_text(f"{BEFORE} she walked into the room and sat down {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"into", "in", "to"}))
    assert [(e.old, e.new) for e in edits] == [("in to", "into")]


def test_a_print_word_split_only_one_way():
    # "therapist" could be "the rapist" and "therapist"; the web has
    # neither, and a word is only read as the web's words when they are there.
    web = galley("the therapist was in the room with them")
    out, edits, declined = fix(web, f"{BEFORE} the therapist was in the room with them {AFTER}")
    assert out == web and edits == [] and declined == []


def test_the_web_text_is_never_split_to_match_print():
    # Web "foritself" against print "for itself": print's words are taken,
    # the web's run-together word is not read as two.
    web = galley("being foritself is not a thing in the world")
    pr = stream_from_text(f"{BEFORE} being for itself is not a thing in the world {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"for", "itself"}))
    assert [(e.old, e.new) for e in edits] == [("foritself", "for itself")]


def test_print_breaking_a_word_in_pieces_is_declined():
    # The text layer adds a space inside a word, or loses a line-end hyphen.
    web = galley("a concerning sign of the times for us")
    out, edits, declined = fix(web, f"{BEFORE} a con cerning sign of the times for us {AFTER}")
    assert out == web and edits == []
    assert [d.reason for d in declined] == ["print-splits-word"]


def test_print_breaking_a_known_word_beside_a_change_is_declined():
    web = galley("our judgment of it was then quite clear")
    pr = stream_from_text(f"{BEFORE} our judg ment on it was then quite clear {AFTER}")
    edits, declined = propose(parse_web(web, "galley"), pr, frozenset({"judgment", "on", "of"}))
    assert edits == [] and [d.reason for d in declined] == ["print-splits-word"]


def test_a_word_the_web_ran_together_is_split_as_print_has_it():
    web = galley("the imposition of order and the impositionof meaning on life")
    pr = stream_from_text(f"{BEFORE} the imposition of order and the imposition of meaning on life {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"imposition", "of"}))
    assert [(e.old, e.new) for e in edits] == [("impositionof", "imposition of")]


def test_a_possessive_apostrophe_moved_is_declined():
    # Print "childrens'" against the web's "children's": the apostrophe after
    # the word is outside the change, so taking the word would drop it.
    web = galley("on young children's perceptions of the world")
    out, edits, declined = fix(web, f"{BEFORE} on young childrens' perceptions of the world {AFTER}")
    assert out == web and [d.reason for d in declined] == ["apostrophe-moved"]


def test_an_apostrophe_print_has_is_taken():
    out, _, _ = fix(galley("as Jaspers wrote in his book"), f"{BEFORE} as Jasper's wrote in his book {AFTER}")
    assert out == galley("as Jasper's wrote in his book")


def test_a_backtick_apostrophe_is_an_apostrophe():
    web = galley("and you're doing that well now")
    out, edits, _ = fix(web, f"{BEFORE} and you`re doing that well now {AFTER}")
    assert out == web and edits == []


def test_a_bracket_or_quote_inside_a_word_is_declined():
    web = galley("he said that I'll be there in time")
    out, edits, declined = fix(web, f'{BEFORE} he said that I"ll be there in time {AFTER}')
    assert out == web and [d.reason for d in declined] == ["print-punctuation"]


def test_a_hyphen_inside_a_line_is_not_a_join():
    out, edits, _ = fix(galley("both pre- and post-war years were hard"),
                        f"{BEFORE} both pre- and post-war years were hard {AFTER}")
    assert edits == []


# ── What it never touches ───────────────────────────────────────────────────


def test_markup_is_kept_byte_for_byte():
    web = (f'<p class="x">{BEFORE} the <em>Dasein</em> could only foresee&#8217;s end '
           f'{AFTER}</p>\n')
    out, _, _ = fix(web, f"{BEFORE} the Dasein could not foresee's end {AFTER}")
    assert out == web.replace("could only foresee", "could not foresee")


def test_a_change_across_markup_is_declined():
    web = galley("that the <em>happy</em> patient was there")
    out, edits, declined = fix(web, f"{BEFORE} that the sad doctor was there {AFTER}")
    assert out == web
    assert edits == []
    assert [d.reason for d in declined] == ["crosses-markup"]


def test_a_difference_without_anchors_is_declined():
    web = "<p>Fourscore years ago our fathers brought forth on this continent a new nation.</p>"
    out, edits, declined = fix(web, "Seven score years ago our fathers brought forth on this continent a new nation.")
    assert out == web
    assert declined and declined[0].reason == "no-anchor"


def test_a_long_difference_is_declined():
    web = galley("one two three four five six seven eight nine ten")
    out, _, declined = fix(web, f"{BEFORE} ab cd ef gh ij kl mn op qr st {AFTER}")
    assert out == web
    assert declined[0].reason == "too-long"


def test_case_and_quote_style_are_not_differences():
    out, edits, _ = fix(galley("the patient's 'world' was"),
                        f"{BEFORE} the Patient’s ‘world’ was {AFTER}")
    assert edits == []


def test_a_reference_list_is_never_changed():
    web = (galley("the case") + "<h2>References</h2>\n"
           "<p>Smith, J. (2001). Being and Tim. London: Routledge and Kegan Paul and Co.</p>\n")
    pr = f"{BEFORE} the case {AFTER}\nReferences\nSmith, J. (2001). Being and Time. London: Routledge and Kegan Paul and Co."
    out, edits, _ = fix(web, pr)
    assert edits == []
    assert out == web


def test_jats_front_matter_and_ref_list_are_left_alone():
    jats = ("<article><front><article-meta><abstract><p>An abstrct about the case and the world"
            "</p></abstract></article-meta></front><body>"
            + galley("could only foresee")
            + "</body><back><ref-list><ref><mixed-citation>Smith, J. Being and Tim. A book of mine"
            "</mixed-citation></ref></ref-list></back></article>")
    pr = (f"An abstract about the case and the world {BEFORE} could not foresee {AFTER} "
          "Smith, J. Being and Time. A book of mine")
    out, edits, _ = fix(jats, pr, kind="jats")
    assert [(e.old, e.new) for e in edits] == [("only", "not")]
    assert "abstrct" in out and "Being and Tim." in out


def test_a_modifier_letter_apostrophe_in_print_is_a_quote_not_a_letter():
    out, edits, _ = fix(galley("dependent on 'Another' is mine"),
                        f"{BEFORE} dependent on \u02bbAnother\u02bc is mine {AFTER}")
    assert edits == []


def test_a_bibliography_article_is_report_only():
    assert protected_reason({"title": "An International Bibliography of the Writings of Medard Boss"}, "30.2", set()) == "bibliography"
    assert protected_reason({"title": "Money and Time"}, "30.1", set()) == ""
    assert protected_reason({"title": "Money and Time"}, "37.2", {"37.2"}) != ""
    assert protected_reason({"title": "A", "_html_extractor": "layout-v1"}, "36.2", set()) == "layout-v1"


def test_digits_are_not_changed():
    web = galley("in the year 1913 Freud wrote this")
    out, edits, _ = fix(web, f"{BEFORE} in the year 1931 Freud wrote this {AFTER}")
    assert out == web


# ── Running heads and page numbers ──────────────────────────────────────────


def _line(text, y, size=10.5, page=1):
    return Line(text, size, page, y, y + 10, 595.0)


def test_running_heads_and_page_numbers_are_dropped():
    lines = [
        _line("Existential Analysis 30.1: January 2019", 18, size=7.0),
        _line(BEFORE + " they could", 100),
        _line("29", 570, size=7.0, page=1),
        _line("Money and Time: Being With Money", 20, size=7.0, page=2),
        _line("not foresee " + AFTER, 41, page=2),
    ]
    st = build_stream(classify(lines))
    assert "January" not in st.text and "Money" not in st.text and "29" not in st.text
    out, _, _ = correct(galley("they could only foresee"), "galley", st)
    assert out == galley("they could not foresee")


def test_footnotes_in_small_type_go_after_the_body():
    lines = [
        _line(BEFORE + " they could", 100),
        _line("1 See the discussion in chapter two.", 520, size=8.5),
        _line("not foresee " + AFTER, 41, page=2),
    ]
    st = build_stream(classify(lines))
    assert st.text.index("foresee") < st.text.index("See the discussion")


def test_a_word_joined_at_a_line_end_hyphen_is_split_where_the_web_has_two_words():
    # Print sets "as-" at a line end and "well" on the next; joined, that is
    # "aswell", a word the dictionary happens to list. The web's two words stand.
    web = galley("they see more of it as well as the rest")
    pr = stream_from_text(f"{BEFORE} they see more of it as-\nwell as the rest {AFTER}")
    edits, declined = propose(parse_web(web, "galley"), pr, frozenset({"aswell", "as", "well"}))
    assert edits == [] and declined == []


def test_a_line_end_hyphen_the_web_kept_is_mended_to_a_known_word():
    web = galley("a feeling that per- vades the whole room")
    pr = stream_from_text(f"{BEFORE} a feeling that per-\nvades the whole room {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"pervades"}))
    assert [(e.old, e.new) for e in edits] == [("per- vades", "pervades")]


def test_a_line_end_hyphen_joining_no_word_changes_nothing():
    web = galley("the split between subject- object in his thought")
    pr = stream_from_text(f"{BEFORE} the split between subject-\nobject in his thought {AFTER}")
    edits, declined = propose(parse_web(web, "galley"), pr, frozenset({"subject", "object"}))
    assert edits == []


def test_a_change_next_to_a_line_end_split_is_made_with_the_web_space():
    web = galley("they see more of it as well as all the rest")
    pr = stream_from_text(f"{BEFORE} they see more of it as-\nwell as the rest {AFTER}")
    edits, _ = propose(parse_web(web, "galley"), pr, frozenset({"aswell", "as", "well"}))
    assert apply_edits(web, edits) == galley("they see more of it as well as the rest")


def test_greek_and_cyrillic_are_left_alone():
    # Symbol fonts put Latin and Cyrillic look-alikes into Greek words.
    web = galley("the word Φαίνω means to show itself here")
    out, edits, declined = fix(web, f"{BEFORE} the word Фαίνω means to show itself here {AFTER}")
    assert out == web and [d.reason for d in declined] == ["greek-or-cyrillic"]


# ── Notes for a human look ──────────────────────────────────────────────────

WORDS = frozenset({"rather", "wilhelm", "claim", "form", "willing"})


def _note(old, new):
    _, edits, _ = fix(galley(f"he said {old} than not"), f"{BEFORE} he said {new} than not {AFTER}")
    return review_note(edits[0], WORDS)


def test_print_not_a_word_is_noted():
    assert _note("rather", "rattier") == "print not a word"


def test_a_misreading_repeated_in_one_article_is_not_a_word():
    # The web text was transcribed article by article: a misreading made
    # twice in one article ("conspiritualty", 37.1) must not count as the
    # journal's own vocabulary and keep itself over print's spelling. A word
    # two articles use ("acausal") does.
    known = words_in_two_articles([
        "the conspiritualty of the age, and conspiritualty again; acausal",
        "an acausal link",
    ])
    assert "acausal" in known
    assert "conspiritualty" not in known
    assert _note("rather", "rattier") == "print not a word"
    e = fix(galley("he said conspiritualty than not"), f"{BEFORE} he said conspirituality than not {AFTER}")[1][0]
    assert review_note(e, WORDS | known) == ""


def test_an_inflected_word_is_a_word():
    assert _note("claim", "claims") == "" and _note("form", "forms") == ""


def test_a_name_print_spells_differently_is_noted_apart():
    assert _note("Wilhelm", "Vilhelm") == "name: print spelling differs"


def test_accents_are_noted_apart():
    assert _note("naïve", "naive") == "print has no accent"
    assert _note("Epochè", "Epoché") == "accents differ"


def test_words_print_adds_from_a_bold_byline_are_declined():
    # A dedication and the author's name under it, both bold at body size;
    # the web text keeps the byline in the front matter.
    lines = [
        _line("for Liliana Lavabelli", 100),
        _line("Spindler", 112),
        _line("Ernest Spindler", 124),
        _line("Talk from the Chair given at the Society's Tenth Anniversary dinner", 136),
    ]
    for ln in lines[:3]:
        ln.bold = True
    st = build_stream(classify(lines))
    web = "<p>for Liliana Lavabelli Spindler</p><p>Talk from the Chair given at the Society's Tenth Anniversary dinner</p>"
    out, edits, declined = correct(web, "galley", st)
    assert out == web and edits == []


def test_a_word_put_right_in_a_bold_line_is_still_changed():
    lines = [_line(BEFORE, 88), _line("Maternal responsibility and the infant", 100), _line(AFTER, 112)]
    lines[1].bold = True
    st = build_stream(classify(lines))
    web = f"<p>{BEFORE}</p><h3>Material responsibility and the infant</h3><p>{AFTER}</p>"
    out, _, _ = correct(web, "galley", st)
    assert "<h3>Maternal responsibility and the infant</h3>" in out


def test_a_capital_at_a_sentence_start_is_not_a_name():
    _, edits, _ = fix(galley("in it. Similarly the rest"), f"{BEFORE} in it. Similarily the rest {AFTER}")
    assert review_note(edits[0], frozenset({"similarly"})) == "print not a word"


def test_a_superscript_note_marker_in_the_web_text_is_kept():
    # Print's text layer drops superscript markers; the web text has them.
    web = galley("the self is never present-at-hand³ as a substance")
    out, edits, declined = fix(web, f"{BEFORE} the self is never present-at-hand as a substance {AFTER}")
    assert out == web and edits == []


def test_a_running_head_at_body_size_is_dropped():
    # Issues 5 and 9.2 set the journal's name at the top of the page in body type.
    lines = [
        _line(f"Journal of the {PUBLISHER}", 18, size=10.5, page=1),
        _line(BEFORE + " a split per-", 100, page=1),
        _line(f"Journal of the {PUBLISHER}", 18, size=10.5, page=2),
        _line("sonality is " + AFTER, 60, page=2),
    ]
    st = build_stream(classify(lines))
    assert "Journal" not in st.text
    web = galley("a split personality is")
    out, edits, _ = correct(web, "galley", st)
    assert out == web and edits == []


def test_a_running_head_run_into_the_first_line_is_cut_off():
    lines = [
        _line(BEFORE + " what was", 100, page=1),
        _line(f"Journal of the {PUBLISHER} is", 18, page=2),
        _line("happening " + AFTER, 40, page=2),
    ]
    st = build_stream(classify(lines))
    assert "Journal" not in st.text and "what was is happening" in st.text


# ── Scans: two readings must agree ──────────────────────────────────────────
#
# A scanned issue's text layer is OCR, with its own misreadings. A change is
# made only where a second, independent reading of the page calls for the
# same one.


def readings(web: str, layer: str, second: str, accepted=frozenset()):
    w = parse_web(web, "galley")
    first, _ = propose(w, stream_from_text(layer))
    pr2 = stream_from_text(second)
    other, _ = propose(w, pr2)
    keep, declined = agree(first, other, accepted)
    return apply_edits(web, keep), keep, declined


def test_scan_change_made_when_both_readings_agree():
    out, keep, declined = readings(galley("they could only foresee"),
                                   f"{BEFORE} they could not foresee {AFTER}",
                                   f"{BEFORE} they could not foresee {AFTER}")
    assert out == galley("they could not foresee")
    assert declined == []


def test_scan_layer_misreading_is_declined_when_the_second_reading_has_the_web_word():
    # The text layer's OCR ran "popular" into "popularge"; the second reading
    # sees "popular", as the web text has it. Nothing changes.
    web = galley("a popular view of therapy")
    out, keep, declined = readings(web, f"{BEFORE} a popularge view of therapy {AFTER}",
                                   f"{BEFORE} a popular view of therapy {AFTER}")
    assert out == web
    assert [d.reason for d in declined] == ["readings-disagree"]


def test_scan_readings_that_differ_from_each_other_change_nothing():
    web = galley("the choice of the client")
    out, _, declined = readings(web, f"{BEFORE} the chaice of the client {AFTER}",
                                f"{BEFORE} the cboice of the client {AFTER}")
    assert out == web
    assert {d.reason for d in declined} == {"readings-disagree"}


def test_scan_change_the_second_reading_alone_sees_is_declined():
    web = galley("could only foresee it")
    out, _, declined = readings(web, f"{BEFORE} could only foresee it {AFTER}",
                                f"{BEFORE} could not foresee it {AFTER}")
    assert out == web
    assert [d.reason for d in declined] == ["readings-disagree"]


def test_scan_readings_must_agree_on_punctuation_too():
    # The same two words, but a comma between them in one reading only.
    web = galley("we know that so he is here")
    out, _, declined = readings(web, f"{BEFORE} we know then, now he is here {AFTER}",
                                f"{BEFORE} we know then now he is here {AFTER}")
    assert out == web
    assert declined


def test_scan_difference_checked_against_the_image_is_made_from_either_reading():
    web = galley("could only foresee it")
    out, keep, _ = readings(web, f"{BEFORE} could only foresee it {AFTER}",
                            f"{BEFORE} could not foresee it {AFTER}", {("only", "not")})
    assert out == galley("could not foresee it")


def test_text_rows_are_lines_top_to_bottom_each_left_to_right():
    boxes = [(100.0, 300.0, 110.0, 340.0, "p.557)."), (101.0, 50.0, 111.0, 120.0, "(Boorse, 1977,"),
             (88.0, 50.0, 98.0, 200.0, "first")]
    assert [[b[4] for b in row] for row in text_rows(boxes)] == [["first"], ["(Boorse, 1977,", "p.557)."]]


def test_text_rows_leave_out_a_box_that_reads_two_lines_as_one():
    boxes = [(100.0, 50.0, 110.0, 200.0, "one line"), (112.0, 50.0, 122.0, 200.0, "next line"),
             (99.0, 220.0, 123.0, 300.0, "both lines run together")]
    assert [[b[4] for b in row] for row in text_rows(boxes)] == [["one line"], ["next line"]]


def test_second_reading_takes_each_line_class_from_the_layer_line_beside_it():
    layer = [(Line("Annual Lecture", 9.0, 1, 20, 30, 600), "margin"),
             (Line("body text here", 11.0, 1, 100, 112, 600), "body"),
             (Line("a footnote", 8.0, 1, 500, 508, 600), "small")]
    second = [Line("Annual Lecture", 0.0, 1, 21, 31, 600), Line("body text here", 0.0, 1, 101, 113, 600),
              Line("a footnote", 0.0, 1, 499, 509, 600), Line("12", 0.0, 1, 570, 580, 600),
              Line("stray words", 0.0, 1, 300, 310, 600)]
    assert [c for _, c in classify_like(second, layer)] == ["margin", "body", "small", "margin", "body"]


def test_text_rows_drop_a_part_of_the_line_read_twice():
    boxes = [(100.0, 50.0, 110.0, 300.0, "a deeper appre-"), (100.0, 200.0, 110.0, 300.0, "deeper appre-")]
    assert [[b[4] for b in row] for row in text_rows(boxes)] == [["a deeper appre-"]]


def test_change_checked_against_the_image_is_placed_by_the_text_before_it():
    web = galley("Miss Wallace, Miss Richards, Miss Price, Miss McCullum, Miss Scott")
    e = manual_edit(parse_web(web, "galley"), "Miss Richards, Miss Price, Miss McCullum",
                    "Miss Bruce, Miss McCallum", "the sentence so that the words agree for a while before Miss Wallace, ")
    assert apply_edits(web, [e]) == galley("Miss Wallace, Miss Bruce, Miss McCallum, Miss Scott")


def test_change_checked_against_the_image_is_not_placed_across_markup_or_twice():
    w = parse_web("<p>one two <em>three</em> four</p><p>one two</p>", "galley")
    assert manual_edit(w, "two three", "two 3", "one ") is None
    assert manual_edit(w, "two", "too", "one ") is None


def test_print_typo_keeps_the_online_word_but_names_and_accents_follow_print():
    assert kept_online("print not a word")
    assert not kept_online("name: print spelling differs")
    assert not kept_online("print has no accent")
    assert not kept_online("accents differ")
    assert not kept_online("")


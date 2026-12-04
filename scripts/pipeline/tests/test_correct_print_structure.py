"""Tests for html_pipeline/correct_print_structure.py: putting print's
structure back (paragraphs run on over a page, numbered lists, sign-offs,
note markers).

IMPORTANT: These tests encode what the CORRECT behaviour should be, determined
by human judgement — NOT by observing what the code currently does. If a test
fails, the CODE is wrong, not the test.

The cases are the readers' findings of 11 Nov 2026 (30.1 Re-visioning
Person-Centred Therapy, 5.1 Heuristic Research, 1.1 Crisis Intervention, the
12.2-21.1 editorials signed by two editors, 21.2 Power and the Social
Dimension), with the sentences around them made up.

Run: pytest scripts/pipeline/tests/test_correct_print_structure.py -v
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from html_pipeline.correct_print_structure import (  # noqa: E402
    PLine,
    apply_splices,
    page_turn_seams,
    plan_joins,
    plan_list_merges,
    plan_markers,
    plan_signoff,
    print_flow,
    sign_lines,
    fold,
    misnumbered,
)

KNOWN = frozenset({"philosophy", "symptoms", "ambitious"})
LEFT, RIGHT, TOP = 51.0, 377.0, 41.0


def page(n: int, texts: list[str], last_short: bool = True, indent_first: bool = False) -> list[PLine]:
    """A page of body lines: full measure, the first indented when it opens a
    paragraph, the last short when it ends one."""
    out = []
    for i, t in enumerate(texts):
        x0 = LEFT + (10 if i == 0 and indent_first else 0)
        x1 = RIGHT if not (last_short and i == len(texts) - 1) else 250.0
        out.append(PLine(t, n, x0, x1, TOP + 12 * i, 10.5))
    return out


def at_turns(lines):
    return [s for s in page_turn_seams(lines)[0] if s.turn]


FILLER = ["some words to fill the page out to a full measure here"] * 4


def two_pages(end_of_page: str, top_of_next: str, *, full=True, indent=False, top=TOP) -> list[PLine]:
    p1 = page(1, FILLER + [end_of_page], last_short=not full)
    p2 = page(2, [top_of_next] + FILLER, indent_first=indent)
    p2[0].y0 = top
    # Text starts at the same height on every later page.
    p3 = page(3, FILLER)
    return p1 + p2 + p3


# ── Paragraphs run on over a page ───────────────────────────────────────────


def test_paragraph_run_on_over_the_page_is_joined():
    # 30.1 Re-visioning: "the scope of this book is / ambitious and many ..."
    lines = two_pages("writing twenty-four chapters over four separate parts, the scope of this book is",
                      "ambitious and many different writing styles await discovery. It is a fierce")
    seams, turns = page_turn_seams(lines)
    assert turns == 2 and len(at_turns(lines)) == 1
    web = ("<p>With twenty-eight contributors writing twenty-four chapters over four separate parts, "
           "the scope of this book is</p><p>ambitious and many different writing styles await discovery.</p>")
    joins, skips = plan_joins(web, "galley", seams, KNOWN)
    assert not skips
    assert apply_splices(web, joins) == (
        "<p>With twenty-eight contributors writing twenty-four chapters over four separate parts, "
        "the scope of this book is ambitious and many different writing styles await discovery.</p>")


def test_jats_paragraphs_on_their_own_lines_are_joined():
    lines = two_pages("the scope of this book is", "ambitious and many different writing styles await discovery")
    seams, _ = page_turn_seams(lines)
    web = "<body><sec>\n<p>the scope of this book is</p>\n<p>ambitious and many different writing styles await discovery</p>\n</sec></body>"
    joins, _ = plan_joins(web, "jats", seams, KNOWN)
    assert apply_splices(web, joins) == (
        "<body><sec>\n<p>the scope of this book is ambitious and many different writing styles await discovery</p>\n</sec></body>")


def test_italics_either_side_of_the_turn_are_kept():
    lines = two_pages("as discovered in the chapter called Dialectics of", "Person and Experiencing which is where it starts")
    seams, _ = page_turn_seams(lines)
    web = "<p>as discovered in the chapter called <em>Dialectics of</em></p><p><em>Person and Experiencing</em> which is where it starts</p>"
    joins, _ = plan_joins(web, "galley", seams, KNOWN)
    assert apply_splices(web, joins) == (
        "<p>as discovered in the chapter called <em>Dialectics of</em> <em>Person and Experiencing</em> which is where it starts</p>")


def test_paragraph_broken_within_a_page_is_joined_too():
    # 37.2-style: the web text broke a paragraph where print runs on mid-page.
    lines = page(1, ["All the novels and stories leave the reader with the feeling",
                     "of a Nietzschean becoming and of the potential of the self", "and so it ends."])
    seams, _ = page_turn_seams(lines)
    web = ("<p>All the novels and stories leave the reader with the feeling</p>"
           "<p>of a Nietzschean becoming and of the potential of the self and so it ends.</p>")
    joins, _ = plan_joins(web, "galley", seams, KNOWN)
    assert [j.kind for j in joins] == ["paragraph (within a page)"]
    assert apply_splices(web, joins).count("<p>") == 1


def test_space_between_lines_within_a_page_is_a_new_paragraph():
    lines = page(1, FILLER + ["All the novels and stories leave the reader with the feeling",
                              "a second line of the paragraph runs on to the margin here", "and so it ends."])
    for ln in lines[5:]:
        ln.y0 += 14  # a blank line's space before the second paragraph
    assert [s for s in page_turn_seams(lines)[0] if s.tail.endswith("feeling")] == []


def test_new_paragraph_at_the_top_of_the_page_is_left_alone():
    # Print indents a paragraph's first line: an indented top line is a new paragraph.
    lines = two_pages("and so on to the end of this line which is full", "and a new paragraph opens here at the top",
                      indent=True)
    assert at_turns(lines) == []


def test_short_last_line_ends_the_paragraph():
    lines = two_pages("the paragraph ends here", "and a new one opens here at the top of the page", full=False)
    assert at_turns(lines) == []


def test_numbered_item_at_the_top_of_the_page_is_a_new_item():
    # 27.1 Existential Therapy Institutes: "22. ..." opens the page, flush like a run-on line.
    lines = two_pages("Istituto di Psicoterapia Esistenziale", "22. Another institute at the top of the page")
    assert at_turns(lines) == []


def test_bracketed_number_or_roman_numeral_opens_a_new_item():
    for head in ("(2) For most of the survey participants", "vii It is unfortunate that, despite"):
        lines = two_pages("the end of the item before runs right to the margin", head)
        assert at_turns(lines) == []


def test_notes_list_is_left_alone():
    lines = two_pages("as Duerckheim says in his book on the subject, p.34-", "35) and so the note goes on to its end")
    seams, _ = page_turn_seams(lines)
    web = ('<p>Body.</p><div class="jats-notes"><ol><li>as Duerckheim says in his book on the subject, p.34-</li>'
           '<li>35) and so the note goes on to its end</li></ol></div>')
    assert plan_joins(web, "galley", seams, KNOWN)[0] == []


def test_page_of_short_lines_says_nothing_about_paragraphs():
    # 27.1 Existential Therapy Institutes: "Email: ..." / "Address: Greece" lines.
    lines = page(1, ["Website: http://institute-eng.example.org/", "Email: institute@example.org",
                     "Address: Greece", "Chair: A Person", "Branch: Logotherapy"], last_short=False)
    for ln, x1 in zip(lines, (300, 200, 150, 180, 220)):
        ln.x1 = x1
    lines[1].x1 = 377.0
    assert page_turn_seams(lines)[0] == []


def test_field_label_opens_a_new_line():
    lines = two_pages("Address: Didotou Street 25 and Asklipiou, GR-10680 Athens, Greece", "Chair: Katerina Poulopoulou")
    assert at_turns(lines) == []


def test_reference_entry_or_web_address_opens_a_new_line():
    for head in ("Vlahos, J. (2019). Talk to Me. London: Penguin", "www.londonfocusing.com and more"):
        lines = two_pages("Tolstoy, L. (2010). Anna Karenina. Penguin Classics: London", head)
        assert at_turns(lines) == []


def test_page_number_set_at_body_size_does_not_stop_the_run_on():
    lines = two_pages("the scope of this book is", "ambitious and many different writing styles await discovery")
    lines.insert(5, PLine("58", 1, 200.0, 212.0, 540.0, 10.5))
    assert len(at_turns(lines)) == 1


def test_space_before_the_first_line_is_a_section_break():
    lines = two_pages("a full line of text that runs right to the margin", "after a space a new section opens",
                      top=TOP + 24)
    assert at_turns(lines) == []


def test_sentence_end_at_a_full_line_is_declined_not_joined():
    # 30.1 A Phenomenology After Husserl: "...meanings here." / "In line with Husserl..."
    # A paragraph that ends exactly at the margin looks the same in print.
    lines = two_pages("Such normalized understandings we have called given meanings here.",
                      "In line with Husserl, we would argue that scientific method in the field")
    seams, _ = page_turn_seams(lines)
    web = ("<p>Such normalized understandings we have called given meanings here.</p>"
           "<p>In line with Husserl, we would argue that scientific method in the field</p>")
    joins, skips = plan_joins(web, "galley", seams, KNOWN)
    assert joins == [] and [s.reason for s in skips] == ["a sentence ends at the turn: print cannot tell"]


def test_word_hyphenated_over_the_page_is_put_together():
    # 5.1 Heuristic Research: "an experiential method of philoso- / phy, seeks to do 'violence'"
    lines = two_pages("whether it is an experiential method of philoso-", "phy, seeks to do violence to the world it studies")
    seams, _ = page_turn_seams(lines)
    web = "<p>whether it is an experiential method of philoso-</p><p>phy, seeks to do violence to the world it studies</p>"
    joins, _ = plan_joins(web, "galley", seams, KNOWN)
    assert apply_splices(web, joins) == (
        "<p>whether it is an experiential method of philosophy, seeks to do violence to the world it studies</p>")


def test_hyphenated_compound_keeps_its_hyphen():
    lines = two_pages("they collaborated in significant inter-", "disciplinary projects with other major social investigators")
    seams, _ = page_turn_seams(lines)
    web = "<p>they collaborated in significant inter-</p><p>disciplinary projects with other major social investigators</p>"
    joins, _ = plan_joins(web, "galley", seams, KNOWN)
    assert apply_splices(web, joins) == (
        "<p>they collaborated in significant inter-disciplinary projects with other major social investigators</p>")


def test_web_text_already_running_on_is_unchanged():
    lines = two_pages("the scope of this book is", "ambitious and many different writing styles await discovery")
    seams, _ = page_turn_seams(lines)
    web = "<p>the scope of this book is <em>ambitious</em> and many different writing styles await discovery</p>"
    assert plan_joins(web, "galley", seams, KNOWN) == ([], [])


def test_a_seam_found_twice_is_declined():
    lines = two_pages("the scope of this book is", "ambitious and many different writing styles await discovery")
    seams, _ = page_turn_seams(lines)
    once = "the scope of this book is</p><p>ambitious and many different writing styles await discovery"
    joins, skips = plan_joins(f"<p>{once}</p><p>{once}</p>", "galley", seams, KNOWN)
    assert joins == [] and skips[0].reason == "seam not found once in the web text"


def test_prose_set_as_a_blockquote_is_declined():
    lines = two_pages("as the author writes in her own words about", "the matter which concerns us all in the end")
    seams, _ = page_turn_seams(lines)
    web = "<p>as the author writes in her own words about</p><blockquote><p>the matter which concerns us all in the end</p></blockquote>"
    joins, skips = plan_joins(web, "galley", seams, KNOWN)
    assert joins == [] and skips[0].reason == "boundary is not a plain paragraph or list item"


def test_footnotes_at_the_foot_of_the_page_do_not_stop_the_run_on():
    lines = two_pages("the scope of this book is", "ambitious and many different writing styles await discovery")
    note = PLine("1 A footnote at the foot of the first page.", 1, LEFT, 300.0, 520.0, 8.0, "small")
    lines.insert(5, note)
    assert len(at_turns(lines)) == 1


def test_list_item_run_on_as_a_paragraph_goes_back_in_the_item():
    # 1.1 Crisis Intervention: item 2 ends 'What did you' and goes on in a <p> after the list.
    lines = two_pages('"What happened?" "What did you',
                      'enjoy doing before this happened?" "What can make you more relaxed?"')
    seams, _ = page_turn_seams(lines)
    web = ('<ol><li>Ask only those questions.</li><li>"What happened?" "What did you</li></ol>'
           '<p>enjoy doing before this happened?" "What can make you more relaxed?"</p>'
           '<ol><li>Questions should be short.</li></ol>')
    joins, _ = plan_joins(web, "galley", seams, KNOWN)
    assert apply_splices(web, joins) == (
        '<ol><li>Ask only those questions.</li><li>"What happened?" "What did you'
        ' enjoy doing before this happened?" "What can make you more relaxed?"</li></ol>'
        '<ol><li>Questions should be short.</li></ol>')


# ── Numbered lists ──────────────────────────────────────────────────────────


def flow_of(text: str):
    return print_flow([PLine(text, 1, LEFT, RIGHT, TOP, 10.5)])


def test_list_print_numbers_on_is_made_one_list():
    # 1.1 Crisis Intervention: print numbers 3. after 1. and 2.; the web starts again at 1.
    flow = flow_of("1. Ask only those questions. 2. What questions are better. 3. Questions should be short. "
                   "4. A person in crisis usually cannot see any pattern.")
    web = ("<ol><li>Ask only those questions.</li><li>What questions are better.</li></ol>"
           "<ol><li>Questions should be short.</li><li>A person in crisis usually cannot see any pattern.</li></ol>")
    joins, _ = plan_list_merges(web, "galley", flow)
    assert apply_splices(web, joins) == (
        "<ol><li>Ask only those questions.</li><li>What questions are better.</li>"
        "<li>Questions should be short.</li><li>A person in crisis usually cannot see any pattern.</li></ol>")


def test_each_item_its_own_list_is_made_one_list():
    # 10.1 Using Language: every item a list of its own, print numbering 1. to 3.
    flow = flow_of("1. Words associate by sound. 2. Sometimes words do not associate because of their sound. "
                   "3. Sometimes a word links many meanings together.")
    web = ("<ol><li>Words associate by sound.</li></ol>\n<ol><li>Sometimes words do not associate because of their sound.</li></ol>"
           "<ol><li>Sometimes a word links many meanings together.</li></ol>")
    joins, _ = plan_list_merges(web, "galley", flow)
    assert apply_splices(web, joins) == (
        "<ol><li>Words associate by sound.</li><li>Sometimes words do not associate because of their sound.</li>"
        "<li>Sometimes a word links many meanings together.</li></ol>")


def test_jats_list_merge():
    flow = flow_of("1. Ask only those questions you need. 2. Questions should be short and plain.")
    web = ('<list list-type="order">\n<list-item>\n<p>Ask only those questions you need.</p>\n</list-item>\n</list>\n'
           '<list list-type="order">\n<list-item>\n<p>Questions should be short and plain.</p>\n</list-item>\n</list>')
    joins, _ = plan_list_merges(web, "jats", flow)
    assert apply_splices(web, joins) == (
        '<list list-type="order">\n<list-item>\n<p>Ask only those questions you need.</p>\n</list-item>\n'
        '<list-item>\n<p>Questions should be short and plain.</p>\n</list-item>\n</list>')


def test_two_lists_print_numbers_separately_stay_two():
    flow = flow_of("1. Information. 2. Support. And then we may ask: 1. Ask only those questions you need.")
    web = "<ol><li>Information.</li><li>Support.</li></ol><ol><li>Ask only those questions you need.</li></ol>"
    assert plan_list_merges(web, "galley", flow) == ([], [])


# ── Sign-offs ───────────────────────────────────────────────────────────────


def body(text: str, n: int = 1, cls: str = "body") -> PLine:
    return PLine(text, n, LEFT, RIGHT, TOP, 10.5, cls)


ENDING = "and the subject of considerable controversy among practitioners and readers alike."


def test_second_editors_signature_is_restored():
    # 12.2-17.2 editorials: print signs "Sabine du Pont / Jon Heaney"; the web text kept one.
    lines = [body("Some words of the editorial " + ENDING), body("Sabine du Pont"), body("Jon Heaney"),
             body("Existential Analysis 12.2", cls="margin")]
    web_letters = fold("Some words of the editorial " + ENDING + "Sabine du Pont")
    printed, why = sign_lines(lines, web_letters, ["Sabine du Pont", "Jon Heaney"])
    # Only what follows the web text's end: its own signature is there already.
    assert printed == ["Jon Heaney"] and not why
    src = f"<p>Some words of the editorial {ENDING}</p><p><strong>Sabine du Pont</strong></p>"
    ins, _ = plan_signoff(src, "galley", web_letters, ["Jon Heaney"])
    assert apply_splices(src, [ins]) == src + "<p><strong>Jon Heaney</strong></p>"


def test_signature_is_added_in_jats_markup_before_the_back_matter():
    letters = fold("Some words " + ENDING)
    src = f"<article><front/><body>\n<p>Some words {ENDING}</p>\n</body>\n<back><ref-list/></back></article>"
    ins, _ = plan_signoff(src, "jats", letters, ["Prof Sabine du Pont", "Dr Marcus Ashby"])
    assert apply_splices(src, [ins]) == (
        f"<article><front/><body>\n<p>Some words {ENDING}</p>\n<p><bold>Prof Sabine du Pont</bold></p>"
        "\n<p><bold>Dr Marcus Ashby</bold></p>\n</body>\n<back><ref-list/></back></article>")


def test_signature_after_the_references_is_found():
    # 19.2 The Myth of the Chemical Cure: the reviewer signs after the reference list.
    lines = [body("I started reading this book " + ENDING), body("References", cls="ref"),
             body("Szasz, T. (1994). Cruel Compassion. Wiley.", cls="ref"), body("Dina Prentice", cls="big"),
             body("Where Three Roads Meet", cls="big")]
    printed, _ = sign_lines(lines, fold("I started reading this book " + ENDING), ["Dina Prentice"])
    assert printed == ["Dina Prentice"]


def test_a_name_in_a_reference_or_a_sentence_is_not_a_signature():
    lines = [body("Our thanks go to " + ENDING), body("Heaney, J. (2010). The Talking Cure.", cls="ref"),
             body("Jon Heaney writes about this in his book on Wittgenstein.")]
    printed, why = sign_lines(lines, fold("Our thanks go to " + ENDING), ["Jon Heaney"])
    assert printed == [] and why


def test_next_articles_byline_is_not_taken():
    lines = [body("The review ends " + ENDING), body("The Next Book Under Review", cls="big"),
             body("Jon Heaney")]
    printed, _ = sign_lines(lines, fold("The review ends " + ENDING), ["Jon Heaney"])
    assert printed == []


def test_signature_set_at_the_end_of_the_last_line():
    # Word-era layouts: "...masterly biography. Simon du" / "Plock"
    lines = [body("Time Passes, and makes a fitting end to this masterly biography. Sabine du Pont")]
    printed, _ = sign_lines(lines, fold("Time Passes, and makes a fitting end to this masterly biography."),
                            ["Sabine du Pont"])
    assert printed == ["Sabine du Pont"]


def test_signoff_not_added_when_something_follows_the_last_paragraph():
    letters = fold("Some words " + ENDING)
    src = f"<p>Some words {ENDING}</p><table><tr><td>x</td></tr></table>"
    ins, why = plan_signoff(src, "galley", letters, ["Jon Heaney"])
    assert ins is None and why


# ── Note markers ────────────────────────────────────────────────────────────


def marked(text: str, sups: list[tuple[str, int]], n: int = 1) -> PLine:
    return PLine(text, n, LEFT, RIGHT, TOP, 10.5, "body", sups)


NOTES = '<div class="jats-notes"><ol><li>One.</li><li>Two.</li></ol></div>'


def test_lost_marker_is_put_back_after_its_word():
    # 4.1 Astrology: "...transition from present to past.7" lost its 7.
    text = "which marks the transition from present to past. And then the next sentence goes on"
    lines = [marked(text, [("2", text.index(" And"))])]
    src = f"<p>which marks the transition from present to past. And then the next sentence goes on</p>{NOTES}"
    ins, skips = plan_markers(src, "galley", lines, {2})
    assert apply_splices(src, ins) == (
        f"<p>which marks the transition from present to past.<sup>2</sup> And then the next sentence goes on</p>{NOTES}")


def test_marker_turned_into_a_stray_quote_is_replaced():
    # 21.2 Power: "'Sein und Zeit' (Being and Time) 1. It will" became "(Being and Time)'. It will".
    text = "this paper reads Sein und Zeit (Being and Time). It will particularly focus on power"
    lines = [marked(text, [("1", text.index(". It"))])]
    src = "<p>this paper reads Sein und Zeit (Being and Time)'. It will particularly focus on power</p>" + NOTES
    ins, _ = plan_markers(src, "galley", lines, {1})
    assert apply_splices(src, ins) == (
        "<p>this paper reads Sein und Zeit (Being and Time)<sup>1</sup>. It will particularly focus on power</p>" + NOTES)


def test_marker_set_as_plain_digits_is_raised():
    # 10.2 Memento Mori: "Being and Time 14)" in plain text.
    text = "as Heidegger says in his great work (Being and Time) and goes on to say more"
    lines = [marked(text, [("2", text.index(") and"))])]
    src = "<p>as Heidegger says in his great work (Being and Time 2) and goes on to say more</p>" + NOTES
    ins, _ = plan_markers(src, "galley", lines, {2})
    assert apply_splices(src, ins) == (
        "<p>as Heidegger says in his great work (Being and Time<sup>2</sup>) and goes on to say more</p>" + NOTES)


def test_jats_marker():
    text = "which marks the transition from present to past. And then the next sentence goes on"
    lines = [marked(text, [("1", text.index(" And"))])]
    src = "<body>\n<p>which marks the transition from present to past. And then the next sentence goes on</p>\n</body>"
    ins, _ = plan_markers(src, "jats", lines, {1})
    assert "past.<sup>1</sup> And" in apply_splices(src, ins)


def test_marker_whose_words_occur_twice_is_reported_not_placed():
    text = "which marks the transition from present to past. And then"
    lines = [marked(text, [("1", text.index(" And"))])]
    src = f"<p>{text}</p><p>{text}</p>" + NOTES
    ins, skips = plan_markers(src, "galley", lines, {1})
    assert ins == [] and skips


def test_marker_already_in_the_web_text_is_left_alone():
    text = "which marks the transition from present to past. And then"
    lines = [marked(text, [("1", text.index(" And"))])]
    src = "<p>which marks the transition from present to past.<sup>1</sup> And then</p>" + NOTES
    assert plan_markers(src, "galley", lines, set()) == ([], [])


def test_marker_set_as_a_superscript_character_is_made_a_sup_not_doubled():
    # 11.1 The World of the Cancer Patient: "time.\u2074Confronted" kept its 4 as a character.
    text = "will lead to their death in a very short time. Confronted with serious disease"
    lines = [marked(text, [("4", text.index(" Confronted"))])]
    src = "<p>will lead to their death in a very short time.\u2074Confronted with serious disease</p>" + NOTES
    ins, _ = plan_markers(src, "galley", lines, {4})
    assert apply_splices(src, ins) == (
        "<p>will lead to their death in a very short time.<sup>4</sup>Confronted with serious disease</p>" + NOTES)


def test_web_markers_renumbered_against_print_are_detected():
    # 24.2 Existential Boredom: print's marker 5 set as 4 in the web text.
    text = "boredom as a mood of being and the abyss of nothingness and then later the great affirmation of life"
    lines = [marked(text, [("4", text.index(" and the abyss")), ("5", text.index(" and then"))])]
    src = ("<p>boredom as a mood of being and the abyss of nothingness<sup>4</sup> and then later the great "
           "affirmation of life</p>")
    assert misnumbered(src, "galley", lines)
    ok = ("<p>boredom as a mood of being<sup>4</sup> and the abyss of nothingness<sup>5</sup> and then later the "
          "great affirmation of life</p>")
    assert not misnumbered(ok, "galley", lines)

"""references_run: the records file the corpus command writes beside each JATS."""

import json
import xml.etree.ElementTree as ET

import references_run as RR
from lib import references as R

JATS = """<?xml version="1.0"?>
<article><back><ref-list>
<ref id="r1"><mixed-citation>Orrin, A. (1988). <italic>The harbour ledgers</italic>. New York: Basic Books.</mixed-citation></ref>
<ref id="r2"><mixed-citation>Tarn, J. (1976). A Baltic taxonomy of the buoy. Journal of Coastal Taxonomy, 6, 164-179.</mixed-citation><pub-id pub-id-type="doi">10.1000/xyz</pub-id></ref>
<ref id="r3"><mixed-citation/></ref>
<ref id="r4"><element-citation><person-group><string-name>Yalom</string-name><string-name>I</string-name></person-group></element-citation></ref>
</ref-list></back></article>"""


def test_text_of_flattens_as_harbours_text_of_does():
    el = ET.fromstring("<m>the <i>Überwelt</i>, is <a>Yalom</a><b>I</b></m>")
    assert RR.text_of(el) == "the Überwelt, is Yalom I"


def test_references_keep_their_position_among_the_refs_and_skip_empty_ones(tmp_path):
    f = tmp_path / "01-x.jats.xml"
    f.write_text(JATS, encoding="utf-8")
    refs = RR.jats_references(f)
    assert [(r["position"], r["raw_text"][:12], r["doi"]) for r in refs] == [(0, "Orrin, A. (1", None), (1, "Tarn, J. (19", "10.1000/xyz"), (3, "Yalom I", None)]


def test_a_records_file_holds_spans_that_fit_the_text(tmp_path):
    f = tmp_path / "01-x.jats.xml"
    f.write_text(JATS, encoding="utf-8")
    rec = RR.article_records(f, "5", R.Hints(), use_print=False, cache=None, fetch=False)
    assert rec["format"] == RR.FORMAT and rec["parser_version"] == R.PARSER_VERSION and rec["article"] == "01-x"
    for ref in rec["references"]:
        for fld in ref["fields"]:
            assert fld["value"] == ref["raw_text"][fld["start"]:fld["end"]]
    json.dumps(rec)  # serialisable as it stands
    first = rec["references"][0]
    assert first["kind"] == "book"


def test_quote_marks_the_pass_added_are_stripped_as_harbours_citation_text_does(tmp_path):
    f = tmp_path / "01-q.jats.xml"
    f.write_text(
        '<article><back><ref-list><ref id="r1"><mixed-citation specific-use="quotes-added">Rowe, H. (1993). '
        '‘<article-title>Anchorage</article-title>’. <source>Journal</source>, 4: 1-9.</mixed-citation></ref>'
        "<ref id=\"r2\"><mixed-citation>Rowe, H. (1994). ‘<article-title>Theirs</article-title>’.</mixed-citation></ref>"
        "</ref-list></back></article>", encoding="utf-8")
    assert [r["raw_text"] for r in RR.jats_references(f)] == [
        "Rowe, H. (1993). Anchorage. Journal, 4: 1-9.", "Rowe, H. (1994). ‘Theirs’."]

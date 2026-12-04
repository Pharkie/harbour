"""The prefix OJS refuses (docs/journal-export-proof.md, 2026-09-03)."""
from xml.etree import ElementTree as ET

JATS = (
    '<article xmlns:xlink="http://www.w3.org/1999/xlink" article-type="research-article">'
    '<body><graphic xlink:href="fig1.jpg" xlink:title="A figure"/></body></article>'
)


def test_ns0_is_what_elementtree_does_on_its_own(monkeypatch):
    # The control: ET's own registry is module state; a fresh mapping reproduces
    # the defect the four stored files carry.
    from xml.etree import ElementTree as ET_

    monkeypatch.setattr(ET_, "_namespace_map", {"http://www.w3.org/XML/1998/namespace": "xml"}, raising=True)
    out = ET_.tostring(ET_.fromstring(JATS), encoding="unicode")
    assert "ns0:href" in out and "xlink:href" not in out


def test_registration_keeps_the_xlink_prefix():
    from lib import jats_namespaces  # noqa: F401 — importing registers

    jats_namespaces.register_jats_namespaces()
    out = ET.tostring(ET.fromstring(JATS), encoding="unicode")
    assert 'xmlns:xlink="http://www.w3.org/1999/xlink"' in out
    assert 'xlink:href="fig1.jpg"' in out and 'xlink:title="A figure"' in out
    assert "ns0" not in out


def test_the_writers_import_the_registration():
    # pipe4 and pipe4b are the two places a JATS file is re-serialised.
    import importlib, inspect

    for mod in ("html_pipeline.pipe4_extract_citations", "html_pipeline.pipe4b_match_dois"):
        src = inspect.getsource(importlib.import_module(mod))
        assert "jats_namespaces" in src, mod

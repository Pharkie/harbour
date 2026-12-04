"""Register the JATS namespace prefixes before ElementTree serialises anything.

ElementTree invents a prefix (``ns0``) for any namespace it was not told a name
for. ``pipe3`` writes JATS as a string with ``xmlns:xlink`` declared literally,
but ``pipe4`` (moving references into ``<back>``) and ``pipe4b`` (writing DOIs
back) re-parse that file and serialise it with ``tree.write`` — and that is
where four stored articles
acquired ``ns0:href``. OJS's ``articleImporter`` matches ``xlink:href`` as a
literal qualified name, gets nothing, resolves the figure path to a directory,
and fails the whole article with exit 0 (docs/journal-export-proof.md, found
2026-09-03). Registration is process-global, so importing this module once,
before any ``tree.write``, is the whole fix.
"""
from xml.etree import ElementTree as ET

JATS_NAMESPACES = {
    "xlink": "http://www.w3.org/1999/xlink",
    "mml": "http://www.w3.org/1998/Math/MathML",
    "ali": "http://www.niso.org/schemas/ali/1.0/",
}


def register_jats_namespaces() -> None:
    for prefix, uri in JATS_NAMESPACES.items():
        ET.register_namespace(prefix, uri)


register_jats_namespaces()

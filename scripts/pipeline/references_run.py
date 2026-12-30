"""Writes `NN-slug.refs.json` beside each article's JATS in the corpus: the references as records with fields.

    python references_run.py [--issue 5.1]... [--hints <site config json>] [--no-print]
                             [--crossref-cache <dir> [--fetch | --fetch-only]] [--dry-run]

The corpus is `HARBOUR_PIPELINE_CORPUS` (see lib/corpus.py). Print's fonts are read from the article's own
galley PDF (`NN-slug.pdf` beside the JATS) when it is there. Crossref is asked only with --fetch, one
request at a time (at most 5 a second, with CROSSREF_EMAIL as the contact address when it is set), and its
answers are kept in the cache directory; without --fetch a cached answer is used. --fetch-only asks Crossref
for every DOI the corpus cites that the cache lacks, writes nothing else, and reads Crossref only.
The files are committed with the corpus, so a re-run is a reviewable diff.
"""

from __future__ import annotations

import copy
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import corpus  # noqa: E402
from lib import references as R  # noqa: E402

FORMAT = 1


def text_of(node: ET.Element) -> str:
    """The text of an element as Harbour's `textOf` (src/lib/jats.ts) flattens it, so spans fit `raw_text`.

    Text either side of an element gets no space; two elements side by side get one."""
    out: list[str] = []

    def last_is_space() -> bool:
        for chunk in reversed(out):
            if chunk:
                return chunk[-1].isspace()
        return True

    def walk(n: ET.Element) -> None:
        if n.text:
            out.append(n.text)
        prev_el = False
        for c in n:
            if prev_el and not last_is_space():
                out.append(" ")
            walk(c)
            prev_el = True
            if c.tail:
                out.append(c.tail)
                prev_el = False

    walk(node)
    return re.sub(r"\s+", " ", "".join(out)).strip()


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def citation_text(node: ET.Element) -> str:
    """`text_of`, less the quote marks the JATS pass added, as Harbour's `citationText` reads it.

    `specific-use="quotes-added"` carries a ‘ and ’ round an article or chapter title
    (docs/journal-references.md §4); any other quote is the author's."""
    if node.get("specific-use") != "quotes-added":
        return text_of(node)
    node = copy.deepcopy(node)
    for parent in list(node.iter()):
        for i, c in enumerate(parent):
            if _local(c.tag) not in ("article-title", "chapter-title"):
                continue
            prev = parent[i - 1] if i else None
            before = (prev.tail if prev is not None else parent.text) or ""
            after = c.tail or ""
            if before.endswith("‘") and after.startswith("’"):
                if prev is not None:
                    prev.tail = before[:-1]
                else:
                    parent.text = before[:-1]
                c.tail = after[1:]
    return text_of(node)


def jats_references(path: Path) -> list[dict]:
    """Each reference of a JATS file as Harbour reads it: its position among the <ref>s, text and DOI."""
    root = ET.parse(path).getroot()
    refs: list[ET.Element] = []

    def collect(n: ET.Element, in_list: bool) -> None:
        for c in n:
            name = _local(c.tag)
            if name == "ref" and in_list:
                refs.append(c)
            else:
                collect(c, in_list or name == "ref-list")

    collect(root, False)
    out = []
    for i, ref in enumerate(refs):
        node = next((c for c in ref.iter() if _local(c.tag) == "mixed-citation"), None)
        if node is None:
            node = next((c for c in ref.iter() if _local(c.tag) == "element-citation"), ref)
        raw = citation_text(node)
        if not raw:
            continue
        doi = next((text_of(p) for p in ref.iter() if _local(p.tag) == "pub-id" and p.get("pub-id-type") == "doi"), None)
        out.append(dict(position=i, raw_text=raw, doi=doi or None))
    return out


def article_records(jats: Path, issue: str, hints: R.Hints, use_print: bool, cache: str | None, fetch: bool) -> dict:
    refs = jats_references(jats)
    fonts = None
    pdf = jats.with_name(jats.name[: -len(".jats.xml")] + ".pdf")
    if use_print and (corpus.pdf_known(pdf)):
        try:
            fonts = R.PrintFonts(corpus.locate_pdf(pdf))
        except Exception as e:  # a PDF that cannot be read means print is not read, not that the run fails
            print(f"print not read for {pdf.name}: {type(e).__name__}", file=sys.stderr)
    records = []
    for r in refs:
        cx = None
        if cache and r["doi"]:
            f = Path(cache) / (re.sub(r"[^A-Za-z0-9._-]", "_", r["doi"].lower()) + ".json")
            if f.exists() or fetch:
                cx = R.crossref_fetch(r["doi"], cache)
        runs = fonts.italic_runs(r["raw_text"]) if fonts else None
        parsed = R.parse_reference(r["raw_text"], issue=issue, hints=hints, italic_runs=runs, crossref=cx)
        records.append(dict(position=r["position"], raw_text=r["raw_text"], doi=r["doi"], kind=parsed["kind"],
                            confidence=parsed["confidence"], placed=parsed["placed"], source="parser",
                            readings=parsed["readings"], fields=parsed["fields"]))
    return dict(format=FORMAT, parser_version=R.PARSER_VERSION, issue=issue, article=jats.name[: -len(".jats.xml")],
                references=records)


def main(argv: list[str]) -> int:
    issues: list[str] = []
    hints_path = cache = None
    use_print, fetch, dry, fetch_only = True, False, False, False
    it = iter(argv)
    for a in it:
        if a == "--issue":
            issues.append(next(it))
        elif a == "--hints":
            hints_path = next(it)
        elif a == "--crossref-cache":
            cache = next(it)
        elif a == "--no-print":
            use_print = False
        elif a == "--fetch":
            fetch = True
        elif a == "--fetch-only":
            fetch_only = True
        elif a == "--dry-run":
            dry = True
        else:
            print(__doc__)
            return 2
    hints = R.load_hints(hints_path)
    out = corpus.output_dir()
    todo = issues or sorted((d.name for d in out.iterdir() if d.is_dir() and re.fullmatch(r"\d+(?:\.\d+)?", d.name)),
                            key=lambda s: tuple(int(x) for x in s.split(".")))
    if fetch_only:
        if not cache:
            print("--fetch-only needs --crossref-cache <dir>")
            return 2
        dois = sorted({r["doi"] for issue in todo for jats in (out / issue).glob("*.jats.xml")
                       for r in jats_references(jats) if r["doi"]})
        # up to 4 requests in flight, never more than 5 a second in all
        import threading
        import time
        from concurrent.futures import ThreadPoolExecutor

        gate, last, done = threading.Lock(), [0.0], [0]

        def ask(doi: str) -> None:
            if (Path(cache) / (re.sub(r"[^A-Za-z0-9._-]", "_", doi.lower()) + ".json")).exists():
                done[0] += 1
                return
            with gate:
                wait = last[0] + 0.21 - time.monotonic()
                if wait > 0:
                    time.sleep(wait)
                last[0] = time.monotonic()
            R.crossref_fetch(doi, cache, pause=0)
            done[0] += 1
            if done[0] % 250 == 0:
                print(f"{done[0]} of {len(dois)} DOIs", flush=True)

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(ask, dois))
        print(f"{len(dois)} DOIs asked for or cached")
        return 0
    total = placed = files = 0
    for issue in todo:
        for jats in sorted((out / issue).glob("*.jats.xml")):
            rec = article_records(jats, issue, hints, use_print, cache, fetch)
            if not rec["references"]:
                continue
            files += 1
            total += len(rec["references"])
            placed += sum(1 for r in rec["references"] if r["placed"])
            if not dry:
                target = jats.with_name(rec["article"] + ".refs.json")
                target.write_text(json.dumps(rec, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{files} files, {total} references, {placed} placed ({100 * placed / total:.0f}%)" if total else "no references")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

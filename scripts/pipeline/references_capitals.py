"""Give every title in a reference bundle its one capitals style (docs/journal-references.md §9).

    python references_capitals.py --bundle <refs-bundle.json.gz> [--bundle <later.json.gz>]... \\
        --dictionary <words.txt.gz> [--decisions <decisions.json>] --out <bundle.json.gz> [--report <dir>]

Each later bundle replaces the articles it holds (by submission id). The corpus
(`HARBOUR_PIPELINE_CORPUS`, see lib/corpus.py) is read for how its own prose capitalises words.
Raw text, spans and values are copied as they are; only `styled` is added, and only where it
differs from `value`. The dictionary is a list of lower-case English words, one a line, kept with
the decisions: a computer's own word list differs from one to the next, and so would the result.
Nothing here writes to a database.
"""

from __future__ import annotations

import csv
import gzip
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import corpus  # noqa: E402
from lib import reference_capitals as C  # noqa: E402

# Words that an author, editor or translator field shows to be someone's name.
_NAME = re.compile(r"[A-Z][a-zà-ÿ]{2,}")


def read_bundles(paths: list[str]) -> list[dict]:
    articles: dict[int, dict] = {}
    for p in paths:
        with gzip.open(p, "rt", encoding="utf-8") as f:
            for a in json.load(f)["articles"]:
                articles[a["submissionId"]] = a
    return list(articles.values())


def build_lexicon(corpus_dir: Path, articles: list[dict], dictionary: Path) -> C.Lexicon:
    text = gzip.decompress(dictionary.read_bytes()).decode() if dictionary.suffix == ".gz" else dictionary.read_text(encoding="utf-8")
    words = frozenset(line.strip() for line in text.splitlines() if line[:1].islower())
    lex = C.Lexicon(dictionary=words)
    for path in sorted(corpus_dir.glob("*/*.jats.xml")):
        body = ET.parse(path).getroot().find("body")
        if body is not None:
            for para in body.iter("p"):
                lex.read(" ".join("".join(para.itertext()).split()))
    names = {m.group().lower() for a in articles for r in a["references"] for f in r["fields"] if f["field"] in ("author", "editor", "translator") for m in _NAME.finditer(f["value"])}
    lex.surnames = frozenset(names) - C.MINOR - {"and", "his", "her"}
    return lex


def load_decisions(path: str | None) -> C.Decisions:
    if not path:
        return C.Decisions()
    j = json.loads(Path(path).read_text(encoding="utf-8"))
    return C.Decisions(frozenset(j.get("common", [])), frozenset(j.get("proper", [])), tuple(j.get("phrases", [])), frozenset(j.get("pairs", [])), j.get("titles", {}), tuple(j.get("english", [])))


def apply(articles: list[dict], lex: C.Lexicon, decisions: C.Decisions) -> tuple[list[dict], list[dict]]:
    """Sets `styled` on the fields that change. Returns the changed and the doubtful titles."""
    changed, doubtful = [], []
    for a in articles:
        for r in a["references"]:
            for f in r["fields"]:
                f.pop("styled", None)
            for f, case, result in C.style_reference(r, lex, decisions):
                row = dict(issue=a["issue"], article=a["stem"], submission=a["submissionId"], position=r["position"], case=case, typed=f["value"], shown=result.text, reason=result.reason or "", reference=r["raw_text"])
                if result.reason:
                    doubtful.append(row)
                if result.text != f["value"]:
                    assert C.only_case_changed(f["value"], result.text)
                    f["styled"] = result.text
                    changed.append(row)
    return changed, doubtful


def write_csv(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["issue", "article", "submission", "position", "case", "typed", "shown", "reason", "reference"])
        w.writeheader()
        w.writerows(rows)


def main(argv: list[str]) -> int:
    def opts(name: str) -> list[str]:
        return [argv[i + 1] for i, a in enumerate(argv) if a == name]

    bundles, out, dictionary = opts("--bundle"), opts("--out"), opts("--dictionary")
    if not bundles or not out or not dictionary:
        print(__doc__)
        return 2
    articles = read_bundles(bundles)
    lex = build_lexicon(corpus.output_dir(), articles, Path(dictionary[0]))
    changed, doubtful = apply(articles, lex, load_decisions((opts("--decisions") or [None])[0]))
    with gzip.open(out[0], "wt", encoding="utf-8") as f:
        json.dump({"source": "reference capitals", "articles": articles}, f, ensure_ascii=False)
    if report := opts("--report"):
        d = Path(report[0])
        d.mkdir(parents=True, exist_ok=True)
        write_csv(d / "changed.csv", changed)
        write_csv(d / "doubtful.csv", doubtful)
    refs = {(r["submission"], r["position"]) for r in changed}
    print(f"{sum(len(a['references']) for a in articles)} references, {len(refs)} change capitals ({len(changed)} titles), {len(doubtful)} doubtful left as typed.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

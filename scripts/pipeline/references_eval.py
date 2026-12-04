"""Field-level accuracy of the reference parser against hand-read references.

    python references_eval.py eval/references/truth_sample100.txt [more truth files] [--show field]

A truth file has one reference per line: `n kind | text` where each field the
reader found is wrapped as `⟦field:text⟧` (codes: au yr oy ti co ed en tr vo is
pp pl pu se doi url ac). Stripping the marks gives the reference's text exactly.

Per field it reports precision (of what the parser found, how much is right) and
recall (of what the reader found, how much the parser found right), for placed
references and for all. A value is right when its letters and digits match the
reader's (case, spacing and punctuation ignored); `exact` is the share of
title and container spans that also match to the character, less the stops and
quote marks at their ends.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import references as R  # noqa: E402

CODES = {
    "au": "author", "yr": "year", "oy": "original_year", "ti": "title", "co": "container", "ed": "editor",
    "en": "edition", "tr": "translator", "vo": "volume", "is": "issue", "pp": "pages", "pl": "place",
    "pu": "publisher", "se": "series", "doi": "doi", "url": "url", "ac": "accessed",
}
REPORT_FIELDS = ("title", "container", "author", "year", "volume", "issue", "pages", "place", "publisher")
MARK = re.compile(r"⟦(\w+):(.*?)⟧", re.S)


def load_truth(path: str | Path) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        head, _, body = line.partition(" | ")
        n, kind = head.split()
        text, pos, fields = "", 0, []
        for m in MARK.finditer(body):
            text += body[pos:m.start()]
            s = len(text)
            text += m.group(2)
            fields.append((CODES[m.group(1)], s, len(text), m.group(2)))
            pos = m.end()
        text += body[pos:]
        out[int(n)] = dict(kind=kind, text=text, fields=fields)
    return out


def alnum(s: str) -> str:
    return re.sub(r"[^0-9a-zà-ÿα-ωάέήίόύώЀ-ӿĀ-ɏͰ-Ͽ]", "", s.lower())


def loose(s: str) -> str:
    return s.strip(" .,;:'‘’\"“”")


def values(fields, name):
    return [v for f, v in fields if f == name]


def score(truth: dict[int, dict], parsed: dict[int, dict]) -> dict:
    """tallies[field][subset] = [truth_count, parsed_count, right, exact_right]."""
    tallies = {f: {"all": [0, 0, 0, 0], "placed": [0, 0, 0, 0]} for f in REPORT_FIELDS}
    kind_ok = {"all": [0, 0], "placed": [0, 0]}
    joint = {"all": [0, 0], "placed": [0, 0]}      # right on both title and container (as the reader read them)
    for n, t in truth.items():
        p = parsed[n]
        text = t["text"]
        subsets = ["all"] + (["placed"] if p["placed"] else [])
        tk = {"book": "book", "edited_book": "edited_book"}.get(t["kind"], t["kind"])
        for sub in subsets:
            kind_ok[sub][1] += 1
            kind_ok[sub][0] += int(p["kind"] == tk)
        both = all(
            [alnum(text[s:e]) for name, s, e, _ in t["fields"] if name == f]
            == [alnum(text[x["start"]:x["end"]]) for x in p["fields"] if x["field"] == f]
            for f in ("title", "container"))
        for sub in subsets:
            joint[sub][1] += 1
            joint[sub][0] += int(both)
        for f in REPORT_FIELDS:
            tv = [(s, e) for name, s, e, _ in t["fields"] if name == f]
            pv = [(x["start"], x["end"]) for x in p["fields"] if x["field"] == f]
            tvals = [text[s:e] for s, e in tv]
            pvals = [text[s:e] for s, e in pv]
            remaining = list(tvals)
            right = exact = 0
            for pvv in pvals:
                key = alnum(pvv)
                hit = next((i for i, x in enumerate(remaining) if alnum(x) == key and key), None)
                if hit is not None:
                    right += 1
                    exact += int(loose(remaining[hit]) == loose(pvv))
                    remaining.pop(hit)
            for sub in subsets:
                c = tallies[f][sub]
                c[0] += len(tvals)
                c[1] += len(pvals)
                c[2] += right
                c[3] += exact
    return {"tallies": tallies, "kind": kind_ok, "joint": joint}


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if not n:
        return 0.0, 0.0
    p = k / n
    d = 1 + z * z / n
    c = p + z * z / (2 * n)
    m = z * ((p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5)
    return (c - m) / d, (c + m) / d


def pct(a: int, b: int) -> str:
    return f"{100 * a / b:5.1f}%" if b else "   -  "


def report(sc: dict, label: str) -> str:
    lines = [f"### {label}", "", "| Field | Placed: precision | recall | n (read / found) | All: precision | recall | n (read / found) |",
             "|---|---|---|---|---|---|---|"]
    for f in REPORT_FIELDS:
        a, p = sc["tallies"][f]["all"], sc["tallies"][f]["placed"]
        lines.append(f"| {f} | {pct(p[2], p[1])} | {pct(p[2], p[0])} | {p[0]} / {p[1]} | {pct(a[2], a[1])} | {pct(a[2], a[0])} | {a[0]} / {a[1]} |")
    k = sc["kind"]
    lines += ["", f"Kind right: {k['all'][0]} of {k['all'][1]} (placed: {k['placed'][0]} of {k['placed'][1]})."]
    for sub in ("placed", "all"):
        r, n = sc["joint"][sub]
        lo, hi = wilson(r, n)
        lines.append(f"Right on both title and container, {sub}: {r} of {n} ({100 * r / n if n else 0:.1f}%, 95% CI {100 * lo:.0f}-{100 * hi:.0f}%).")
    return "\n".join(lines)


def readings(truth: dict[int, dict], samples: dict[str, dict], corpus: str | None, cache: str | None, fetch: bool) -> dict:
    """Print's italics and Crossref's record for each sampled reference, where they exist."""
    out: dict[int, dict] = {n: {} for n in truth}
    fonts: dict[str, object] = {}
    if corpus:
        os.environ["HARBOUR_PIPELINE_CORPUS"] = corpus
        from lib import corpus as C
    for n, t in truth.items():
        s = samples.get(str(n))
        if not s:
            continue
        if corpus:
            try:
                pdf = str(C.locate_pdf(C.output_dir() / s["issue"] / (s["stem"] + ".pdf")))
                if pdf not in fonts:
                    fonts[pdf] = R.PrintFonts(pdf)
                out[n]["italic_runs"] = fonts[pdf].italic_runs(t["text"])
            except Exception as e:  # a missing PDF means print is not read, not that the run fails
                print(f"print not read for {n}: {type(e).__name__}", file=sys.stderr)
        if s.get("doi") and cache:
            p = Path(cache) / (re.sub(r"[^A-Za-z0-9._-]", "_", s["doi"].lower()) + ".json")
            if p.exists() or fetch:
                out[n]["crossref"] = R.crossref_fetch(s["doi"], cache)
    return out


def parse_all(truth: dict[int, dict], kw: dict[int, dict]) -> dict[int, dict]:
    return {n: R.parse_reference(t["text"], **kw.get(n, {})) for n, t in truth.items()}


def main(argv: list[str]) -> int:
    opts: dict[str, str | None] = {}
    rest: list[str] = []
    it = iter(argv)
    for a in it:
        if a in ("--show", "--samples", "--corpus", "--crossref-cache", "--hints"):
            opts[a] = next(it)
        elif a == "--fetch":
            opts[a] = "1"
        else:
            rest.append(a)
    show = opts.get("--show")
    truth: dict[int, dict] = {}
    for p in rest:
        truth.update(load_truth(p))
    samples: dict[str, dict] = {}
    for p in (opts.get("--samples") or "").split(","):
        if p:
            samples.update(json.loads(Path(p).read_text()))
    hints = R.load_hints(opts.get("--hints"))
    kw = readings(truth, samples, opts.get("--corpus"), opts.get("--crossref-cache"), "--fetch" in opts)
    for n in truth:
        kw[n]["issue"] = samples.get(str(n), {}).get("issue")
        kw[n]["hints"] = hints
    parsed = parse_all(truth, kw)
    sc = score(truth, parsed)
    print(report(sc, f"{len(truth)} references, {sum(1 for p in parsed.values() if p['placed'])} placed"))
    if show:
        for n, t in truth.items():
            tv = [alnum(v) for f, s, e, v in t["fields"] if f == show]
            pv = [alnum(t["text"][x["start"]:x["end"]]) for x in parsed[n]["fields"] if x["field"] == show]
            if tv != pv:
                print(f"\n{n} {'PLACED' if parsed[n]['placed'] else ''} {t['text']}\n   read : {tv}\n   found: {pv}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

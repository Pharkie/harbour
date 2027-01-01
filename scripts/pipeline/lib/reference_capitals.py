"""One capitals style for reference lists (docs/journal-references.md §9).

Whole works (what the site sets in italic) take headline case; parts (what it puts in quotes) take
sentence case. Only letters change case: every result has the length of the text it came from and is
equal to it when both are lower-cased. A title the rules cannot decide is left as it is and reported.

Nothing here is specific to one journal. What one journal knows (names, phrases, titles settled by
hand) comes in as `Decisions`; how its own prose capitalises words comes in as `Lexicon`.
"""

from __future__ import annotations

import collections
import re
from dataclasses import dataclass, field

WHOLE_WORKS = {"book", "edited_book", "thesis", "report", "web_page", "film", "unpublished"}
PARTS = {"chapter", "article", "magazine_article", "other"}

# New Hart's Rules, headline case: articles, conjunctions and prepositions are lower-case.
MINOR = frozenset(
    "a an the and but or nor of in on at to by for from with into onto upon within without between through "
    "about against among amongst over under after before towards toward beyond behind during around across "
    "along until unto via per vs v as than".split()
)
# Words that are a preposition or an adverb by their use, and "is it a name's particle": left as typed.
AS_TYPED = frozenset(
    "up off out down near past since like till von van de der den del della da di du la le les el al ben ter ten y "
    "et d l s t ed eds edn pp p vol vols no nos ibid cf eg ie viz sic circa ca c".split()
)
FOREIGN = {
    "German": "der die das und ueber über für fur zur zum des dem den ein eine einer eines einem einen als von vom zwischen oder nicht ist sich bei durch ohne wie mit".split(),
    "French": "le la les des du et une aux au dans sur pour avec sans chez ou entre est ne pas que qui comme".split(),
    "Spanish or Italian": "el los las y en una por sobre del il lo gli della delle nel nella e che per un una".split(),
    "Dutch or Scandinavian": "het een och og er är av på til med som om att".split(),
}
# Words of the foreign lists that are also everyday English: they prove nothing alone.
_ENGLISH_TOO = frozenset("die das des den a as bei am an in on or so ist e per me to mit wie son pour sur dans ou ne pas que qui comme en un med om er av til sans est war".split())

# A capital on one of these after other words is often part of a body's or a test's name.
NAMED_THINGS = frozenset(
    "association society institute college university council federation foundation trust department ministry "
    "organisation organization committee clinic hospital centre center school service scale inventory "
    "questionnaire index profile measure test manual survey".split()
)

# Short words of other languages that, beside a word English does not have, show the title is not English.
MARKS = frozenset("de da do das des dos na em am im dem del la le les un une et e i o van en om til och y qui ce ich der die den ein und pas za ze u w s".split())

WORD = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)*")
TOKEN = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")


def lower_char(c: str) -> str:
    low = c.lower()
    return low if len(low) == 1 else c


def upper_char(c: str) -> str:
    up = c.upper()
    return up if len(up) == 1 and up.lower() == c else c


def lower_word(w: str) -> str:
    return "".join(lower_char(c) for c in w)


def cap_word(w: str) -> str:
    return upper_char(w[0]) + w[1:]


def fold(s: str) -> str:
    return "".join(lower_char(c) for c in s)


def only_case_changed(before: str, after: str) -> bool:
    return len(before) == len(after) and all(a == b or (a.lower() == b.lower() and len(a.lower()) == 1) for a, b in zip(before, after))


def base_form(w: str) -> str:
    """The word without its possessive."""
    return re.sub(r"['’]s?$", "", fold(w))


@dataclass
class Lexicon:
    """How running prose writes each word when it is not at the start of a sentence."""

    dictionary: frozenset[str] = frozenset()  # lower-case headwords of an English dictionary
    lower: collections.Counter = field(default_factory=collections.Counter)
    upper: collections.Counter = field(default_factory=collections.Counter)
    pair_upper: collections.Counter = field(default_factory=collections.Counter)
    pair_any: collections.Counter = field(default_factory=collections.Counter)
    surnames: frozenset[str] = frozenset()

    def read(self, paragraph: str) -> None:
        tokens = list(WORD.finditer(paragraph))
        prev = None
        for i, m in enumerate(tokens):
            before = paragraph[: m.start()].rstrip()
            mid = bool(before) and (before[-1].islower() or before[-1] in ",;")
            w = m.group()
            key = base_form(w)
            if mid:
                (self.upper if w[0].isupper() else self.lower)[key] += 1
            if prev and paragraph[prev.end() : m.start()] == " ":
                pair = (base_form(prev.group()), key)
                if mid:
                    self.pair_any[pair] += 1
                    if w[0].isupper() and prev.group()[0].isupper():
                        self.pair_upper[pair] += 1
            prev = m

    def english(self, w: str) -> bool:
        w = base_form(w)
        if w in self.dictionary or self.lower[w] >= 5:
            return True
        for end, put in (("s", ""), ("es", ""), ("ies", "y"), ("ed", ""), ("ed", "e"), ("ing", ""), ("ing", "e"), ("ly", ""), ("ally", ""), ("ness", "")):
            if w.endswith(end) and len(w) - len(end) > 2 and (w[: len(w) - len(end)] + put) in self.dictionary:
                return True
        for a, b in (("isation", "ization"), ("ise", "ize"), ("our", "or"), ("tre", "ter"), ("ll", "l"), ("ae", "e"), ("ogue", "og"), ("yse", "yze")):
            if a in w and w.replace(a, b) in self.dictionary:
                return True
        return False

    def evidence(self, w: str) -> str:
        """'common', 'proper' or 'unsure': may this capitalised word be lower-cased?"""
        key = base_form(w)
        up, low = self.upper[key], self.lower[key]
        if up + low == 0:
            return "unsure"  # "Nova Scotia": a dictionary headword alone proves nothing
        share = low / (up + low)
        if share >= 0.97 and low >= 3 and self.english(key):
            return "common"
        if share <= 0.15 and up >= 2:
            return "proper"
        if up + low < 6 and up == 0 and self.english(key):
            return "common"
        return "unsure"


@dataclass
class Decisions:
    """What a person has settled for one journal."""

    common: frozenset[str] = frozenset()  # lower-case in a part's title wherever the evidence is mixed
    proper: frozenset[str] = frozenset()  # always keeps its capital
    phrases: tuple[str, ...] = ()  # names of several words, written as they must stand
    titles: dict = field(default_factory=dict)  # title as typed -> title as styled ("" = as typed)
    english: tuple[str, ...] = ()  # beginnings of titles that are English although they look foreign


def language(title: str, lex: Lexicon) -> str | None:
    """The language of a title that is not English, or None. Its own capitals then stand."""
    words = [fold(w) for w in WORD.findall(title)]
    if not words:
        return None
    if any(w[:2] in ("l'", "l’", "d'", "d’") and len(w) > 4 and not lex.english(w[2:]) for w in words):
        return "French"
    unknown = [w for w in words if not lex.english(w) and base_form(w) not in lex.surnames and w not in MARKS]
    for name, marks in FOREIGN.items():
        strong = [w for w in words if w in marks and w not in _ENGLISH_TOO]
        if strong and (unknown or len(strong) >= 2):
            return name
    if any(w[:2] in ("l'", "l’", "d'", "d’") and len(w) > 4 and not lex.english(w[2:]) for w in words):
        return "French"
    if unknown and any(w in MARKS for w in words):
        return "not English"
    english_glue = any(w in ("the", "of", "and", "to", "for", "with", "on", "its", "their") for w in words)
    if len(unknown) >= 2 and not english_glue:
        return "not English"
    if len(words) >= 2 and len(unknown) * 2 >= len(words):
        return "not English"
    return None


def quoted_ranges(text: str) -> list[tuple[int, int]]:
    """Stretches inside quote marks: a work or a phrase quoted in a title keeps its own capitals."""
    out = []
    for pattern in (r"“[^”]*”", r"(?<![^\W_])‘.*?’(?![^\W_])", r'"[^"]*"', r"(?<![^\W_])'.+?'(?![^\W_])", r"«[^»]*»"):
        out += [m.span() for m in re.finditer(pattern, text)]
    return out


@dataclass
class Result:
    text: str
    reason: str | None = None  # why it was left as typed although it may not be in the style


def _tokens(title: str):
    """Each word, with whether it starts the title or a subtitle and whether it is a later part of a hyphened word."""
    found = list(TOKEN.finditer(title))
    for i, m in enumerate(found):
        before = title[: m.start()].rstrip()
        first = i == 0
        opens = None
        if not first:
            bare = before.rstrip("\"'‘“([")
            bare = bare.rstrip()
            if bare.endswith((":", "?", "!")):
                opens = "colon" if bare.endswith(":") else "stop"
            elif bare.endswith("."):
                prev = found[i - 1].group()
                opens = "stop" if len(prev) > 3 and title[m.start() - 1] == " " else "abbreviation"
            elif re.search(r"(\s[-–—]{1,2}|[–—]|\s/)$", bare) or re.search(r"[-–—]\s+$", title[: m.start()]):
                opens = "dash"
            elif before.endswith(("(", "[", "‘", "“", '"')) or before.endswith(" '"):
                opens = "bracket"
        hyphened = m.start() > 0 and title[m.start() - 1] == "-" and m.start() > 1 and title[m.start() - 2].isalnum()
        yield i, m, first, opens, hyphened, i == len(found) - 1


def _odd(w: str) -> bool:
    """Capitals inside the word, or digits: an acronym or a name with its own form."""
    return any(c.isupper() for c in w[1:]) or any(c.isdigit() for c in w)


def _phrase_spans(title: str, phrases) -> list[tuple[int, str]]:
    low = fold(title)
    out = []
    for p in phrases:
        for m in re.finditer(r"(?<![^\W_])" + re.escape(fold(p)) + r"(?![^\W_])", low):
            out.append((m.start(), p))
    return out


def _names_a_thing(found, i: int, title: str) -> bool:
    """"Philadelphia Association", "Royal College of": a capitalised word beside the word for a body or a test."""

    def capital(j: int) -> bool:
        return 0 < j < len(found) and found[j][1].group()[0].isupper() and fold(found[j][1].group()) not in MINOR

    def thing(j: int) -> bool:
        return 0 <= j < len(found) and fold(found[j][1].group()) in NAMED_THINGS

    return (thing(i) and capital(i - 1)) or (thing(i + 1) and capital(i + 1))


def _spelt_out(found, i: int, title: str) -> bool:
    """The words an acronym in brackets stands for are a name: "Trent Attribution Profile (TAP)"."""
    for j in range(i + 1, len(found)):
        acronym = found[j][1]
        if title[acronym.start() - 1 : acronym.start()] == "(" and acronym.group().isupper() and len(acronym.group()) > 1:
            before = [m.group() for _, m, *_ in found[:j] if fold(m.group()) not in MINOR]
            span = before[-len(acronym.group()) :]
            return "".join(w[0] for w in span).upper() == acronym.group() and found[i][1].group() in span
    return False


def headline(title: str, lex: Lexicon, decisions: Decisions) -> Result:
    out = list(title)
    for i, m, first, opens, hyphened, last in _tokens(title):
        w = m.group()
        low = fold(w)
        if hyphened or _odd(w) or re.fullmatch(r"[ivxlc]{2,}", w) or title[m.start() - 1 : m.start()] in (".", "@", "/") or title[m.end() : m.end() + 1] == "@":
            continue
        starts = first or opens in ("colon", "stop", "dash")
        if starts:
            if low not in AS_TYPED or first:
                out[m.start()] = upper_char(title[m.start()])
        elif low in MINOR:
            # After a comma a capital article opens a subtitle ("Philosophy, A Chronicle"): as typed.
            if low in ("a", "an", "the") and title[: m.start()].rstrip().endswith(","):
                continue
            # Before a stop or at the end it is not a preposition ("What We Live By").
            if low == "a" and title[m.end() : m.end() + 1] in (".", ")", ""):
                continue
            if not last and not re.match(r"\s*[:?!.,;)\]–—-]", title[m.end() :]) and not opens:
                out[m.start()] = lower_char(title[m.start()])
        elif low in AS_TYPED or len(w) == 1:
            continue
        else:
            out[m.start()] = upper_char(title[m.start()])
    return Result("".join(out))


def sentence(title: str, lex: Lexicon, decisions: Decisions, keep: tuple[tuple[int, int], ...] = ()) -> Result:
    """`keep` holds stretches that are not this title's own words (a book named in it)."""
    out = list(title)
    unsure: list[str] = []
    held = list(keep) + quoted_ranges(title)
    for at, p in _phrase_spans(title, decisions.phrases):
        held.append((at, at + len(p)))
    found = list(_tokens(title))
    for i, m, first, opens, hyphened, _last in found:
        w = m.group()
        if any(s <= m.start() < e for s, e in held):
            continue
        if first:
            if w[0].islower() and w.isalpha() and lex.english(w) and title[m.end() : m.end() + 1] != ".":
                out[m.start()] = upper_char(title[m.start()])
            continue
        if not w[0].isupper() or opens in ("stop", "abbreviation", "dash", "bracket") or _odd(w):
            continue
        if len(w) == 1:
            # The article "A", not a letter ("Part A", "Type A behaviour").
            before = found[i - 1][1].group().lower()
            if w == "A" and title[m.end() : m.end() + 1] == " " and before not in ("part", "group", "type", "appendix", "cluster", "section", "plan", "vitamin", "category"):
                out[m.start()] = "a"
            continue
        key = base_form(w)
        if key in decisions.proper:
            continue
        verdict = "common" if key in decisions.common else lex.evidence(w)
        if key not in decisions.common:
            if w != w.rstrip("s") and re.search(r"['’]s?$", w) and key in lex.surnames:
                verdict = "proper"
            elif key in lex.surnames and verdict == "common":
                verdict = "unsure"
        if verdict == "common" and (_names_a_thing(found, i, title) or _spelt_out(found, i, title)):
            verdict = "unsure"
        if verdict == "common" and key not in decisions.common:
            # Two capitalised words that prose writes as a name ("World War").
            for j in (i - 1, i + 1):
                if 0 <= j < len(found):
                    a, b = (found[j][1], m) if j < i else (m, found[j][1])
                    if title[a.end() : b.start()] == " " and a.group()[0].isupper() and b.group()[0].isupper():
                        pair = (base_form(a.group()), base_form(b.group()))
                        if lex.pair_upper[pair] >= 3 and lex.pair_upper[pair] * 2 >= lex.pair_any[pair]:
                            verdict = "unsure"
        if verdict == "common":
            out[m.start()] = lower_char(title[m.start()])
        elif verdict == "unsure":
            unsure.append(w)
    if unsure:
        return Result(title, "may be a name or a term: " + ", ".join(dict.fromkeys(unsure)))
    return Result("".join(out))


def style_title(title: str, case: str, lex: Lexicon, decisions: Decisions, keep=()) -> Result:
    """`case` is "headline" or "sentence". Text settled by hand wins; another language keeps its capitals."""
    settled = decisions.titles.get(title)
    if settled is not None:
        settled = settled.get(case) if isinstance(settled, dict) else settled
    if settled is not None:
        out = settled or title
        if not only_case_changed(title, out):
            raise ValueError(f"a settled title changes more than capitals: {title!r} -> {out!r}")
        return Result(out)
    lang = None if title.startswith(decisions.english) else language(title, lex)
    if lang in FOREIGN:
        return Result(title)
    letters = [c for c in title if c.isalpha()]
    if letters and all(c.isupper() for c in letters) and len(WORD.findall(title)) > 1:
        return Result(title, "typed in capitals")
    result = headline(title, lex, decisions) if case == "headline" else sentence(title, lex, decisions, tuple(keep))
    if lang:
        differs = result.text != title or result.reason
        return Result(title, "may not be English" if differs else None)
    for at, p in _phrase_spans(result.text, decisions.phrases):
        # A name is put back as written only where its first capital was typed ("Being and Nothingness").
        if case == "sentence" and (at == 0 or title[at].isupper()):
            result.text = result.text[:at] + p + result.text[at + len(p) :]
    assert only_case_changed(title, result.text), (title, result.text)
    return result


def styled_spans(ref: dict) -> list[tuple[dict, str]]:
    """The fields of one reference the site marks as titles, each with its case. Nothing on a plain reference."""
    if not ref.get("placed"):
        return []
    kind = ref.get("kind")
    out = []
    for f in ref.get("fields", []):
        name, ordinal = f["field"], f.get("ordinal", 0)
        if kind in WHOLE_WORKS:
            case = "headline" if name == "title" else None
        elif kind in PARTS:
            case = "headline" if name == "container" else "sentence" if name == "title" else None
        elif kind == "conference_paper":
            case = "sentence" if name == "title" else "headline" if name == "container" and ordinal > 0 else None
        else:
            case = None
        if case:
            out.append((f, case))
    return out


def style_reference(ref: dict, lex: Lexicon, decisions: Decisions) -> list[tuple[dict, str, Result]]:
    spans = styled_spans(ref)
    out = []
    for f, case in spans:
        keep = []
        if case == "sentence":
            keep = [(g["start"] - f["start"], g["end"] - f["start"]) for g, c in spans if c == "headline" and f["start"] <= g["start"] and g["end"] <= f["end"]]
        result = style_title(f["value"], case, lex, decisions, keep)
        out.append((f, case, result))
    return out

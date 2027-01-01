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

# Everyday words that are never half of a name, beside the minor words.
FUNCTION_WORDS = MINOR | frozenset("is are was were can could do does did will would how why what when where who which both about our my your his her its their we i you it he she they not no if so often else ever".split())
# A name may begin with one of these in lower case ("de Beauvoir"): a first word is then left as typed.
PARTICLES = frozenset("von van de der den del della da di du la le ter ten".split())
# Shortened words that end in a full stop inside a title: what follows is not a new sentence.
ABBREVIATIONS = frozenset(
    "phil assoc proc psychol psychiat psychother dept univ prof soc inst intl natl amer brit trans supp ser "
    "no vol pt ed eds st dr mr mrs ms bull arch rev ann jour jnl hosp cent comm clin psych educ".split()
)
# Words that alone show a title is not English: English has no such word.
DECISIVE = frozenset("und och für über nicht zur sich ist het een et".split())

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
    pairs: frozenset[str] = frozenset()  # "west coast": beside a name, the second (or first) word is still lower-case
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
        if strong and (unknown or len(strong) >= 2 or any(w in DECISIVE for w in strong)):
            return name
    if any(w[:2] in ("l'", "l’", "d'", "d’") and len(w) > 4 and not lex.english(w[2:]) for w in words):
        return "French"
    if unknown and any(w in MARKS for w in words):
        return "not English"
    english_glue = any(w in ("the", "of", "and", "to", "for", "with", "on", "its", "their") for w in words)
    if not english_glue and any(w[0].islower() and not w.isascii() and fold(w) in unknown for w in WORD.findall(title)):
        return "not English"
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


@dataclass
class Token:
    """A word of a title and how it stands there."""

    at: int
    end: int
    text: str
    first: bool
    last: bool
    # What it follows: "colon", "question" (? or !), "stop", "abbreviation", "dash", "bracket", or None.
    opens: str | None
    part: int  # 0 for a whole word or the first part of a joined one, 1 for the second part, and so on
    parts: int  # how many parts the joined word has (1 for a word on its own)
    attached: bool = False  # the rest of a word whose start is bracketed: "(im)possible"

    @property
    def fold(self) -> str:
        return fold(self.text)


def _joined(title: str, a: re.Match, b: re.Match) -> bool:
    """"Person-Centred", "Service–Learning": one word of two parts."""
    return title[a.end() : b.start()] in ("-", "–", "‐", "‑")


def _opens(title: str, before: str, previous: str, word: str, lex: Lexicon) -> str | None:
    bare = re.sub(r"(?<=\s)[\"'‘“(\[]+$", "", before).rstrip()
    gap = title[len(before) :][:1].isspace() or before != bare
    if bare.endswith(":"):
        return "colon"
    if re.search(r"[?!]['’\"”)\]]*$", bare):
        # "'Who am I?' asks the patient": the sentence goes on after the closing mark.
        return "question" if gap and bare[-1] in "?!" else None
    if bare.endswith("."):
        short = len(previous) == 1 and previous.isalpha() or len(previous) <= 3 and not previous.isdigit() and not lex.english(previous) and not (previous.isupper() and len(previous) == 3)
        if (short or fold(previous) in ABBREVIATIONS) and not bare.endswith(".."):
            return "abbreviation"
        return "stop" if gap else "abbreviation"
    if re.search(r"(\s[-–—]{1,2}|[–—]|\s/)$", bare):
        return "dash"
    if bare.endswith("-") and gap:
        # "18- to 24-year-olds" is one range, "Dreaming- a study" a subtitle.
        return None if fold(word) in ("to", "and", "or") else "dash"
    if before.endswith(("(", "[", "‘", "“", '"')) or before.endswith(" '"):
        return "bracket"
    return None


def _tokens(title: str, lex: Lexicon) -> list[Token]:
    found = list(TOKEN.finditer(title))
    out: list[Token] = []
    for i, m in enumerate(found):
        part = out[-1].part + 1 if i and _joined(title, found[i - 1], m) else 0
        before = title[: m.start()].rstrip()
        opens = _opens(title, before, found[i - 1].group(), m.group(), lex) if i and not part else None
        attached = bool(i) and re.search(r"[(\[][^\W_]+[)\]]$", title[: m.start()]) is not None
        out.append(Token(m.start(), m.end(), m.group(), i == 0, i == len(found) - 1, opens, part, 1, attached))
    for i in range(len(out) - 1, -1, -1):
        size = out[i + 1].parts if i + 1 < len(out) and out[i + 1].part else out[i].part + 1
        out[i].parts = size
    return out


def broken_word(title: str, lex: Lexicon) -> str | None:
    """"P hilosophical", "Sa rtre": a word typed with a space inside it. Its capitals cannot be trusted."""
    found = list(TOKEN.finditer(title))
    for a, b in zip(found, found[1:]):
        if title[a.end() : b.start()] != " " or not b.group()[0].islower() or not b.group().isalpha() or not a.group().isalpha():
            continue
        whole = a.group() + b.group()
        if len(whole) < 6 or len(b.group()) < 3 or lex.english(b.group()) or a.group() == "a":
            continue
        if len(a.group()) == 1 and a.group() not in "AIO" or base_form(whole) in lex.surnames or base_form(whole) in lex.dictionary or lex.lower[base_form(whole)] >= 3:
            return f"{a.group()} {b.group()}"
    return None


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


def _names_a_thing(found: list[Token], i: int) -> bool:
    """"Philadelphia Association", "Royal College of": a capitalised word beside the word for a body or a test."""

    def capital(j: int) -> bool:
        return 0 < j < len(found) and found[j].text[0].isupper() and found[j].fold not in MINOR

    def thing(j: int) -> bool:
        return 0 <= j < len(found) and found[j].fold in NAMED_THINGS

    return (thing(i) and capital(i - 1)) or (thing(i + 1) and capital(i + 1))


def _spelt_out(found: list[Token], i: int, title: str) -> bool:
    """The words an acronym in brackets stands for are a name: "Trent Attribution Profile (TAP)"."""
    for j in range(i + 1, len(found)):
        acronym = found[j]
        if title[acronym.at - 1 : acronym.at] == "(" and acronym.text.isupper() and len(acronym.text) > 1:
            before = [t.text for t in found[:j] if t.fold not in MINOR]
            span = before[-len(acronym.text) :]
            return "".join(w[0] for w in span).upper() == acronym.text and found[i].text in span
    return False


def headline(title: str, lex: Lexicon, decisions: Decisions) -> Result:
    out = list(title)
    for t in _tokens(title, lex):
        w, low = t.text, t.fold
        before, after = title[t.at - 1 : t.at] if t.at else "", title[t.end : t.end + 1]
        if _odd(w) or t.attached or re.fullmatch(r"[ivxlc]{2,}", w) or before in (".", "@", "/") or after == "@":
            continue
        if t.part:
            # Both halves of a joined word take a capital; a minor word inside does not ("Face-to-Face").
            if low in MINOR and t.part < t.parts - 1:
                out[t.at] = lower_char(title[t.at])
            elif len(w) > 1 and low not in PARTICLES and lex.english(w):
                out[t.at] = upper_char(title[t.at])
            continue
        if t.first:
            if low not in PARTICLES:
                out[t.at] = upper_char(title[t.at])
        elif t.opens in ("colon", "question") or (t.opens == "stop" and low not in ("and", "or", "of")) or (t.opens == "dash" and (low not in MINOR or low in ("a", "an", "the"))):
            if low not in AS_TYPED:
                out[t.at] = upper_char(title[t.at])
        elif t.parts > 1 and low in MINOR:
            out[t.at] = upper_char(title[t.at])
        elif low in MINOR:
            if low in ("a", "an", "the") and title[: t.at].rstrip().endswith(";"):
                out[t.at] = upper_char(title[t.at])
                continue
            # After a comma a capital article opens a subtitle ("Philosophy, A Chronicle"): as typed.
            if low in ("a", "an", "the") and title[: t.at].rstrip().endswith(","):
                continue
            # Before a stop or at the end it is not a preposition ("What We Live By").
            if low == "a" and after in (".", ")", ""):
                continue
            ends = t.last or re.match(r"\s*[:?!]", title[t.end :])
            if ends and len(w) > 1:
                out[t.at] = upper_char(title[t.at])
            elif low in ("and", "or", "nor", "but") or not re.match(r"\s*[.,;)\]–—-]", title[t.end :]) and t.opens in (None, "abbreviation", "stop", "dash"):
                out[t.at] = lower_char(title[t.at])
        elif low in AS_TYPED or len(w) == 1:
            continue
        else:
            out[t.at] = upper_char(title[t.at])
    return Result("".join(out))


def sentence(title: str, lex: Lexicon, decisions: Decisions, keep: tuple[tuple[int, int], ...] = ()) -> Result:
    """`keep` holds stretches that are not this title's own words (a book named in it)."""
    out = list(title)
    unsure: list[str] = []
    held = list(keep) + quoted_ranges(title)
    for at, p in _phrase_spans(title, decisions.phrases):
        held.append((at, at + len(p)))
    found = _tokens(title, lex)
    verdicts: dict[int, str] = {}
    for i, t in enumerate(found):
        w = t.text
        if any(s <= t.at < e for s, e in held):
            continue
        if t.first or t.opens == "question":
            if w[0].islower() and w.isalpha() and t.fold not in PARTICLES and lex.english(w) and title[t.end : t.end + 1] != ".":
                out[t.at] = upper_char(title[t.at])
            continue
        if not w[0].isupper() or t.opens == "stop" or (t.opens == "abbreviation" and t.fold not in MINOR) or _odd(w):
            continue
        if len(w) == 1:
            # The article "A", not a letter ("Part A", "Type A behaviour").
            before = found[i - 1].fold
            if w == "A" and title[t.end : t.end + 1] == " " and before not in ("part", "group", "type", "appendix", "cluster", "section", "plan", "vitamin", "category"):
                out[t.at] = "a"
            continue
        verdicts[i] = _verdict(found, i, title, lex, decisions)
    for i, verdict in verdicts.items():
        t = found[i]
        if verdict == "common" and not _beside_a_name(found, i, title, verdicts, lex, decisions):
            out[t.at] = lower_char(title[t.at])
        elif verdict != "proper":
            unsure.append(t.text)
    if unsure:
        return Result(title, "may be a name or a term: " + ", ".join(dict.fromkeys(unsure)))
    return Result("".join(out))


def _verdict(found: list[Token], i: int, title: str, lex: Lexicon, decisions: Decisions) -> str:
    """Is the capitalised word at `i` "common" (lower it), "proper" (keep it) or "unsure"?"""
    w, key = found[i].text, base_form(found[i].text)
    if key in decisions.proper:
        return "proper"
    settled = key in decisions.common
    verdict = "common" if settled else lex.evidence(w)
    if verdict != "common":
        return verdict
    if not settled and key in lex.surnames:
        return "proper" if w != w.rstrip("s") and re.search(r"['’]s?$", w) else "unsure"
    if _names_a_thing(found, i) or _spelt_out(found, i, title):
        return "unsure"
    if i + 1 < len(found) and found[i + 1].part and _odd(found[i + 1].text):
        return "unsure"  # "Co-SPACE"
    if not settled:
        # Two capitalised words that prose writes as a name ("World War").
        for a, b in ((i - 1, i), (i, i + 1)):
            if 0 <= a and b < len(found) and title[found[a].end : found[b].at] == " " and found[a].text[0].isupper() and found[b].text[0].isupper():
                pair = (base_form(found[a].text), base_form(found[b].text))
                if lex.pair_upper[pair] >= 3 and lex.pair_upper[pair] * 2 >= lex.pair_any[pair]:
                    return "unsure"
    return "common"


def _beside_a_name(found: list[Token], i: int, title: str, verdicts: dict[int, str], lex: Lexicon, decisions: Decisions) -> bool:
    """"Otto Rank", "West Point", "Waitangi Tribunal": an everyday word next to one that keeps its capital may be
    part of the name, whatever the word list says, until a person has settled the pair."""
    if found[i].fold in FUNCTION_WORDS:
        return False
    for j in (i - 1, i + 1):
        if not 0 <= j < len(found) or (j > i and found[i].opens):
            continue
        a, b = (found[j], found[i]) if j < i else (found[i], found[j])
        other = found[j]
        if title[a.end : b.at] != " " or not other.text[0].isupper() or verdicts.get(j) == "common" or len(other.text) == 1:
            continue
        if other.first and (other.fold in MINOR or lex.english(other.text)):
            continue
        if other.opens in ("stop", "question") and lex.english(other.text):
            continue
        if j < i and re.search(r"['’]s?$", other.text):
            continue  # "Freud's Theory"
        if f"{fold(a.text)} {fold(b.text)}" not in decisions.pairs:
            return True
    return False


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
    if not lang and (broken := broken_word(title, lex)):
        return Result(title, f"a word is broken: {broken}")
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

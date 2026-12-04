"""Make a plausible Existential Analysis article PDF with a real text layer.

Why this exists: the article-rebuild feature could only be designed against
guesses until something real went through the pipeline, and the private corpus is
not on every machine. This produces a PDF the extractor accepts, so the whole
chain can be exercised end to end on a laptop.

  python scripts/dev/make-article-pdf.py /tmp/article.pdf [pages-of-body]

🛑 THE TYPESETTING IS THE POINT, not the prose. pipe1d classifies every line by
FONT FAMILY AND SIZE, so a PDF that reads correctly to a person still fails the
audit if it is set wrong:

    sans bold >= 14pt    title        (TITLE_MIN_SIZE)
    sans bold >= 10pt    byline       (BYLINE_MIN_SIZE)
    serif bold >= 11.5   heading      (HEADING_MIN_SIZE)
    <= 8.5pt             furniture    (running heads and folios)

The first version of this script set the title in Times-Bold and the audit
refused it outright with "no title line found" — which is exactly what an office
would get by exporting from Word, and worth knowing before anyone tries.

Not a fixture of lorem ipsum: the shape is what the extractor keys on — a title
block, a byline, an abstract, running heads with printed page numbers, and a
References section at the end.
"""
import sys
import fitz

TITLE = "Psychophobia: how does it come into our practice and how might we reduce its impact?"
AUTHOR = "Rezgar Mohammadi"
ABSTRACT = (
    "This paper considers the fear of the psychological that practitioners meet in "
    "consulting rooms and in themselves. Drawing on Heidegger's account of falling "
    "and on clinical material from eight years of practice, it argues that psychophobia "
    "is not a failure of insight but a defensible response to being seen."
)
PARAS = [
    "The consulting room is not a neutral space. A client who arrives having waited "
    "eleven months for an assessment arrives already interpreted, already filed. What "
    "they fear is rarely the therapy itself; it is the category.",
    "Heidegger's das Man is usually read as a claim about conformity. Read alongside "
    "the referral letter, it is a claim about administration. The they-self is not only "
    "what everyone does — it is what the form allows one to be.",
    "I want to distinguish three registers in which this fear appears. The first is the "
    "fear of the diagnosis as a description. The second is the fear of the diagnosis as "
    "a prediction. The third, and the one I take to be most common, is the fear of the "
    "diagnosis as a permission for others to stop listening.",
    "A supervisee described a client who would not say the word depression, though she "
    "described every symptom of it without hesitation. The refusal was not denial. She "
    "had watched her mother become, in the family's telling, a diagnosis with a person "
    "attached, and she had decided that this would not be said of her.",
    "If that is right, then the reduction of psychophobia is not a matter of "
    "psychoeducation. Explaining the diagnosis more clearly addresses the first register "
    "and worsens the third. What helps is a demonstration that the description has not "
    "replaced the describing.",
    "Existential practice has a particular advantage here, and a particular temptation. "
    "The advantage is that it does not need the category to proceed. The temptation is "
    "to make a virtue of that, and to leave the client to carry the categorising world "
    "alone once they step outside.",
]
REFERENCES = [
    "Cohn, H. W. (1997) Existential Thought and Therapeutic Practice. London: Sage.",
    "Heidegger, M. (1962) Being and Time. Trans. J. Macquarrie and E. Robinson. Oxford: Blackwell.",
    "Laing, R. D. (1960) The Divided Self. London: Tavistock.",
    "Spinelli, E. (2007) Practising Existential Psychotherapy. London: Sage.",
    "van Doorne, E. (2012) Existential Counselling and Psychotherapy in Practice. London: Sage.",
]

W, H = fitz.paper_size("a5")
LEFT, RIGHT, TOP, BOT = 56, 56, 64, 60
SERIF = "Times-Roman"
SERIF_I = "Times-Italic"
SERIF_B = "Times-Bold"
# 🛑 pipe1d classifies by FONT FAMILY and size, not position:
#   sans bold >= 14pt   -> title        (TITLE_MIN_SIZE)
#   sans bold >= 10pt   -> byline       (BYLINE_MIN_SIZE)
#   serif bold >= 11.5  -> heading      (HEADING_MIN_SIZE)
#   anything <= 8.5pt   -> furniture    (running heads, folios)
SANS_B = "Helvetica-Bold"


def wrap(page, text, x, y, width, size, font=SERIF, leading=None):
    leading = leading or size * 1.45
    words, line = text.split(), ""
    for w in words:
        trial = (line + " " + w).strip()
        if fitz.get_text_length(trial, fontname=font, fontsize=size) > width:
            page.insert_text((x, y), line, fontname=font, fontsize=size)
            y += leading
            line = w
        else:
            line = trial
    if line:
        page.insert_text((x, y), line, fontname=font, fontsize=size)
        y += leading
    return y


def build(path, first_printed_page=11, drop_references=False, pages_of_body=None):
    doc = fitz.open()
    width = W - LEFT - RIGHT
    printed = first_printed_page
    page = doc.new_page(width=W, height=H)
    y = TOP

    y = wrap(page, TITLE, LEFT, y, width, 14.5, SANS_B, 18)
    y += 8
    page.insert_text((LEFT, y), AUTHOR, fontname=SANS_B, fontsize=10.5)
    y += 22
    page.insert_text((LEFT, y), "Abstract", fontname=SERIF_B, fontsize=12)
    y += 14
    y = wrap(page, ABSTRACT, LEFT, y, width, 9.5, SERIF, 13)
    y += 16

    body = PARAS * (pages_of_body or 3)
    for para in body:
        need = 60
        if y > H - BOT - need:
            page.insert_text((LEFT, H - 40), str(printed), fontname=SERIF, fontsize=7)
            printed += 1
            page = doc.new_page(width=W, height=H)
            page.insert_text((LEFT, 40), "Rezgar Mohammadi", fontname=SERIF_I, fontsize=7)
            y = TOP
        y = wrap(page, para, LEFT, y, width, 10.5, SERIF, 14.5)
        y += 10

    if not drop_references:
        if y > H - BOT - 100:
            page.insert_text((LEFT, H - 40), str(printed), fontname=SERIF, fontsize=7)
            printed += 1
            page = doc.new_page(width=W, height=H)
            y = TOP
        y += 12
        page.insert_text((LEFT, y), "References", fontname=SERIF_B, fontsize=12)
        y += 16
        for r in REFERENCES:
            y = wrap(page, r, LEFT, y, width, 9.5, SERIF, 12.5)
            y += 4

    page.insert_text((LEFT, H - 40), str(printed), fontname=SERIF, fontsize=7)
    doc.save(path)
    print(f"{path}: {doc.page_count} pages, printed {first_printed_page}-{printed}")
    doc.close()


if __name__ == "__main__":
    out = sys.argv[1]
    build(out, pages_of_body=int(sys.argv[2]) if len(sys.argv) > 2 else 3)

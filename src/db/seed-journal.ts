import { asc, eq, inArray } from "drizzle-orm";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { db } from "./client.js";
import { archiveReviews, articleAuthors, citations, journalArticles, journalAuthors, journalIssues, journalSections } from "./schema/index.js";
import { ojsAuthorKey } from "../lib/journal-authors.js";
import { uploadGalley } from "../services/galleys.js";
import { putObject } from "../services/storage.js";
import { monthYearKey } from "../lib/format.js";
import { DOI_PREFIX, JOURNAL_TITLE } from "../lib/org.js";

// Demo journal content (no PII — fictional authors/affiliations). Run once from
// the main seed; skips if any issue already exists (authors have no natural
// unique key, so we don't want to half-insert on re-run). The real journal
// comes from OJS; this is the dev/demo seed only.
//
// DATES HAVE TO RUN IN VOLUME ORDER. Two issues a year, January and July, one
// volume per year. Dev data that can't have happened produces bug reports
// about the code (production holds all 69 issues from July 1990).
//
// The volumes deliberately span two decades (24 in 2013, 35–36 in 2024–25), so
// the Decade facet has something to filter. A facet group hides itself below two
// usable options, so a seed inside one decade silently removes the control and
// takes its spec down with it. A GAP between volumes is fine — this is a sample,
// not an archive.

type ArticleSeed = {
  slug: string;
  title: string;
  subtitle?: string;
  authors: string[]; // names; first is primary
  access: "open" | "paywall";
  doi?: string;
  abstract?: string;
  bodyHtml?: string;
};

const ISSUES: { slug: string; volume: number; number: number; title: string; published: string; articles: ArticleSeed[] }[] = [
  {
    slug: "ea-36-2",
    volume: 36,
    number: 2,
    title: "On grief, time and the limits of language",
    published: "2025-07-14",
    articles: [
      {
        slug: "mourning-as-a-mode-of-attention",
        title: "Mourning as a mode of attention",
        subtitle: "On the temporal grain of bereavement, and what it asks of the listening therapist.",
        authors: ["Olumide Adesina"],
        access: "open",
        doi: `${DOI_PREFIX}/ea.36.2.001`,
        abstract:
          "This paper argues that mourning is best understood not as a sequence of stages but as a re-orientation of attention. Drawing on Husserl’s account of inner time-consciousness and three clinical vignettes from long-term work with bereaved adults, I propose that the therapist’s task is to attune to a temporality that is neither past, present, nor future, but the gathering of all three around an absence.",
        // 🛑 "Bowlby" IS A FIXTURE, not decoration. It appears in this body and
        // in no title, abstract or author name anywhere in the seed, so a search
        // for it proves full-text search reaches the body.
        // tests/e2e/journal.spec.ts reads it. If it is edited out, or
        // added to a title, that spec stops testing anything.
        bodyHtml: `<h2>1. Introduction</h2>
<p>The literature on grief in psychotherapy is dominated by stage theories (Kübler-Ross, Bowlby, Worden), each useful as a teaching device, each inadequate as a description of what actually unfolds in the consulting room. What clients describe, when invited to describe rather than to fit themselves to a model, is something less linear: a collapse and re-gathering of attention around the missing.</p>
<p>The phenomenological tradition has resources for thinking about this differently. Husserl’s analyses of <em>retention</em>, <em>protention</em> and the living present offer a finer-grained vocabulary than the stages literature allows.</p>
<blockquote>“What clients describe is a collapse and re-gathering of attention around the missing, not a journey through stages.”</blockquote>
<h2>2. The phenomenology of grief</h2>
<p>To say that mourning is a <em>mode</em> of attention is to insist that it is not a content of consciousness but a way consciousness arranges itself. The bereaved person does not contain grief as a vessel contains water; she is grief, for a stretch, the way a swimmer is in the water.</p>
<figure><img src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjAwIiBoZWlnaHQ9IjQ4MCIgdmlld0JveD0iMCAwIDEyMDAgNDgwIj48cmVjdCB3aWR0aD0iMTIwMCIgaGVpZ2h0PSI0ODAiIGZpbGw9IiNmZmYiLz48ZyBmb250LWZhbWlseT0iSGVsdmV0aWNhLEFyaWFsLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMzQiIGZpbGw9IiMxMTEiIHRleHQtYW5jaG9yPSJtaWRkbGUiPjxsaW5lIHgxPSI4MCIgeTE9IjI0MCIgeDI9IjExMjAiIHkyPSIyNDAiIHN0cm9rZT0iIzExMSIgc3Ryb2tlLXdpZHRoPSI0Ii8+PGNpcmNsZSBjeD0iMjAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjIwMCIgeT0iMTkwIj5SZXRlbnRpb248L3RleHQ+PGNpcmNsZSBjeD0iNjAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjYwMCIgeT0iMTkwIj5MaXZpbmcgcHJlc2VudDwvdGV4dD48Y2lyY2xlIGN4PSIxMDAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjEwMDAiIHk9IjE5MCI+UHJvdGVudGlvbjwvdGV4dD48L2c+PC9zdmc+" alt="A time line with three points: retention, the living present and protention." width="600" height="240"><figcaption>Figure 1: <em>The living present</em>, after Husserl.</figcaption></figure>
<h2>3. Three vignettes</h2>
<p>The three vignettes that follow are composites, with names and identifying details changed; consent was given by all parties for the underlying material to be used in this form.</p>
<h3>Vignette I: “The clock that won’t restart”</h3>
<p>K., a man in his late forties, came to therapy nine months after his wife’s sudden death. He described his time as broken into two: a period before, in which the clock ran, and a period after, in which the clock had stopped and he could not start it again.</p>
<figure><img src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjAwIiBoZWlnaHQ9IjQ4MCIgdmlld0JveD0iMCAwIDEyMDAgNDgwIj48cmVjdCB3aWR0aD0iMTIwMCIgaGVpZ2h0PSI0ODAiIGZpbGw9IiNmZmYiLz48ZyBmb250LWZhbWlseT0iSGVsdmV0aWNhLEFyaWFsLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMzQiIGZpbGw9IiMxMTEiIHRleHQtYW5jaG9yPSJtaWRkbGUiPjxsaW5lIHgxPSI4MCIgeTE9IjI0MCIgeDI9IjExMjAiIHkyPSIyNDAiIHN0cm9rZT0iIzExMSIgc3Ryb2tlLXdpZHRoPSI0Ii8+PGNpcmNsZSBjeD0iMjAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjIwMCIgeT0iMTkwIj5CZWZvcmU8L3RleHQ+PGNpcmNsZSBjeD0iNjAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjYwMCIgeT0iMTkwIj5UaGUgbG9zczwvdGV4dD48Y2lyY2xlIGN4PSIxMDAwIiBjeT0iMjQwIiByPSIxNCIgZmlsbD0iIzExMSIvPjx0ZXh0IHg9IjEwMDAiIHk9IjE5MCI+QWZ0ZXI8L3RleHQ+PC9nPjwvc3ZnPg==" alt="A time line with three points: before, the loss and after." width="600" height="240"><figcaption>Figure 2: <em>Time broken in two</em>, as K. described it.</figcaption></figure>
<h2>4. Attention as ethical posture</h2>
<p>If mourning is a mode of attention, then the therapist’s attention is not incidental to the work but constitutive of it. To attend well to a grieving person is to lend one’s own temporal capacities to a consciousness that has, for the moment, lost them.</p>
<h2>5. Conclusion</h2>
<p>The stages were never wrong so much as mis-levelled: they describe contents that may pass through a grieving life, but not the underlying re-arrangement of attention that makes those contents possible. It is to that re-arrangement that the existential therapist attends.</p>`,
      },
      {
        // 🛑 PAYWALLED **AND** CARRIES A BODY, deliberately — do not "tidy" the
        // body away, and do not flip this to open. Every paywalled article on prod
        // has a body; without one here the gate branch renders trivially and no
        // local run can catch the full text leaking to a signed-out visitor.
        // This article is what tests/e2e/journal-paywall-body.spec.ts reads the
        // needle FROM.
        //
        // 🛑 AND "inarticulacy", in section 3 of the body below, is a SECOND
        // needle. It appears nowhere else in the seed — no title, no abstract,
        // no author — so searching for it finds this paywalled article and
        // nothing but, which is how tests/e2e/journal.spec.ts proves the
        // search results quote no paywalled body text at a signed-out reader.
        slug: "the-unsayable-in-clinical-practice",
        title: "The unsayable in clinical practice",
        authors: ["Jay Bardwell"],
        access: "paywall",
        doi: `${DOI_PREFIX}/ea.36.2.002`,
        abstract:
          "What is the status of what cannot be said in therapy? This paper distinguishes the merely-not-yet-said from the structurally unsayable, and argues that conflating them produces a characteristic clinical error.",
        bodyHtml: `<h2>1. Two silences</h2>
<p>A client falls silent. The therapist, trained to wait, waits. But waiting is not one thing, and the silence being waited on is not one thing either. There is the silence of a sentence being assembled, and there is the silence of a region of experience for which no sentence is being assembled, because none can be.</p>
<p>I want to call the first the <em>merely-not-yet-said</em> and the second the <em>structurally unsayable</em>, and to argue that the difference between them is the difference between two quite distinct clinical tasks.</p>
<h2>2. What the not-yet-said asks for</h2>
<p>The not-yet-said is ordinary and it is common. It is shame, or the wish not to disappoint, or the plain difficulty of finding a word for something felt. It responds to time, to safety, and to the therapist’s willingness to be unhurried. Almost everything written about silence in the counselling literature is written about this.</p>
<blockquote>“The error is not waiting too long. The error is waiting at all, for something that was never going to arrive in words.”</blockquote>
<h2>3. What the structurally unsayable is not</h2>
<p>The structurally unsayable is not a hidden content. It is not a memory behind a door, nor a repressed proposition awaiting the right key. To treat it as one, as a not-yet-said that has been unusually stubborn, is the characteristic error I have in mind, and it produces a characteristic outcome: a client who begins to experience their own inarticulacy as a failure of cooperation.</p>
<h3>An illustration</h3>
<p>R., a woman in her sixties, spent four months circling something about her father’s last week. Each session she reached a point and stopped. My assumption, unexamined for most of that time, was that a sentence existed and she was not yet able to say it. When I eventually said aloud that perhaps there was nothing there to be put into words, she wept, and told me that she had been trying for four months to produce something she did not have.</p>
<h2>4. Attending to a limit</h2>
<p>If the unsayable is a limit rather than a content, the therapist's task changes shape entirely. One does not excavate a limit. One accompanies someone at it. In practice that means saying what one sees rather than asking what it means, and being willing to let a description stand without a resolution attached to it.</p>
<h2>5. Conclusion</h2>
<p>Nothing here argues that therapists should talk less about silence. It argues that the two silences ask for opposite things, and that the profession's vocabulary, which has one word for both, makes the confusion easy and the correction hard.</p>`,
      },
      {
        slug: "heidegger-contra-manualised-therapy",
        title: "Heidegger contra the manualised therapy",
        authors: ["Helen Marlowe"],
        access: "paywall",
        doi: `${DOI_PREFIX}/ea.36.2.003`,
        abstract:
          "A reading of Being and Time against the protocolisation of psychological treatment, arguing that manualisation forecloses precisely the disclosive encounter that makes therapy therapeutic.",
      },
      {
        slug: "time-finitude-consulting-room",
        title: "Time, finitude and the consulting room",
        authors: ["Anna Linden"],
        access: "paywall",
        doi: `${DOI_PREFIX}/ea.36.2.004`,
        abstract:
          "On how the finitude of the therapeutic hour, and of the life it sits within, shapes what can happen between two people in a room.",
      },
      {
        slug: "three-notes-on-the-gathering",
        title: "Three notes on “the gathering”",
        authors: ["Clio Fabula"],
        access: "paywall",
        doi: `${DOI_PREFIX}/ea.36.2.005`,
        abstract: "Three short studies on Heidegger’s notion of Versammlung and its uses for thinking about clinical memory.",
      },
      {
        slug: "reviews-36-2",
        title: "Book Review: The Examined Hour",
        authors: ["Peter Hallam"],
        access: "open",
        doi: `${DOI_PREFIX}/ea.36.2.006`,
        abstract: "A review of a recent book on time and the therapeutic hour.",
      },
    ],
  },
  {
    slug: "ea-36-1",
    volume: 36,
    number: 1,
    title: "Heidegger, after the manualised therapy",
    published: "2025-01-20",
    articles: [
      { slug: "the-mood-of-the-clinic", title: "The mood of the clinic", authors: ["Owen Tarrant"], access: "paywall", doi: `${DOI_PREFIX}/ea.36.1.001`, abstract: "On Stimmung and the felt atmosphere of therapeutic settings." },
      { slug: "after-protocol", title: "After protocol: what evidence forgets", authors: ["Luca Ferraro"], access: "paywall", doi: `${DOI_PREFIX}/ea.36.1.002`, abstract: "A critique of the evidence-base discourse from a phenomenological standpoint." },
      { slug: "on-the-threshold-of-speech", title: "On the threshold of speech", authors: ["Olumide Adesina"], access: "open", doi: `${DOI_PREFIX}/ea.36.1.003`, abstract: "How clients arrive at the edge of what they can say, and what the therapist does there." },
    ],
  },
  {
    slug: "ea-35-2",
    volume: 35,
    number: 2,
    title: "Existential perspectives on race",
    published: "2024-07-15",
    articles: [
      { slug: "witness-and-attention", title: "Race, witness, attention", authors: ["Olumide Adesina"], access: "paywall", doi: `${DOI_PREFIX}/ea.35.2.001`, abstract: "On bearing witness across difference in the consulting room." },
      { slug: "belonging-and-its-refusals", title: "Belonging and its refusals", authors: ["Ilse Brandt"], access: "paywall", doi: `${DOI_PREFIX}/ea.35.2.002`, abstract: "Phenomenology of belonging and exclusion." },
      { slug: "the-look-revisited", title: "The look, revisited", authors: ["Nicholas Pryce"], access: "open", doi: `${DOI_PREFIX}/ea.35.2.003`, abstract: "Sartre’s account of the look read through contemporary clinical experience." },
    ],
  },
  {
    slug: "ea-35-1",
    volume: 35,
    number: 1,
    title: "Phenomenology of the everyday",
    published: "2024-01-22",
    articles: [
      { slug: "the-texture-of-mornings", title: "The texture of mornings", authors: ["Anna Linden"], access: "paywall", doi: `${DOI_PREFIX}/ea.35.1.001`, abstract: "On habit, routine and the phenomenology of ordinary time." },
      { slug: "tools-ready-to-hand", title: "Tools ready-to-hand", authors: ["Helen Marlowe"], access: "paywall", doi: `${DOI_PREFIX}/ea.35.1.002`, abstract: "Zuhandenheit and the clinical encounter with the everyday." },
      { slug: "small-rooms", title: "Small rooms", authors: ["Owen Tarrant"], access: "open", doi: `${DOI_PREFIX}/ea.35.1.003`, abstract: "The lived space of therapy and what its smallness affords." },
    ],
  },
  {
    slug: "ea-24-2",
    volume: 24,
    number: 2,
    title: "Climate, dread, attunement",
    published: "2013-07-17",
    articles: [
      { slug: "climate-grief-consulting-room", title: "Climate grief and the consulting room", authors: ["Helen Marlowe"], access: "paywall", doi: `${DOI_PREFIX}/ea.24.2.001`, abstract: "Working with ecological dread as an existential rather than merely affective matter." },
      { slug: "dread-without-object", title: "Dread without an object", authors: ["Luca Ferraro"], access: "paywall", doi: `${DOI_PREFIX}/ea.24.2.002`, abstract: "Angst, anxiety and the difference that makes clinically." },
      { slug: "attunement-as-method", title: "Attunement as method", authors: ["Saskia Verhoeven"], access: "open", doi: `${DOI_PREFIX}/ea.24.2.003`, abstract: "On attunement as the existential therapist’s primary instrument." },
    ],
  },
  {
    slug: "ea-24-1",
    volume: 24,
    number: 1,
    title: "On vocation",
    published: "2013-01-23",
    articles: [
      { slug: "the-call-and-the-career", title: "The call and the career", authors: ["Ilse Brandt"], access: "paywall", doi: `${DOI_PREFIX}/ea.24.1.001`, abstract: "Vocation between calling and employment." },
      { slug: "reading-levinas-in-supervision", title: "Reading Levinas in supervision", authors: ["Olumide Adesina"], access: "paywall", doi: `${DOI_PREFIX}/ea.24.1.002`, abstract: "The face of the other in the supervisory relationship." },
      { slug: "becoming-a-therapist", title: "Becoming a therapist", authors: ["Nicholas Pryce"], access: "open", doi: `${DOI_PREFIX}/ea.24.1.003`, abstract: "On the long formation of a practitioner." },
    ],
  },
];

const AFFILIATIONS: Record<string, string> = {
  "Olumide Adesina": "School of Psychotherapy, Regent’s University London · UKCP reg.",
  "Jay Bardwell": "New School of Psychotherapy and Counselling, London",
  "Helen Marlowe": "Department of Philosophy, University of Edinburgh",
  "Anna Linden": "Independent practice, Bristol · UKCP reg.",
  "Clio Fabula": "Metanoia Institute, London",
  "Peter Hallam": "Metanoia Institute, London",
  "Owen Tarrant": "Independent practice, London",
  "Luca Ferraro": "Independent practice, Manchester",
  "Ilse Brandt": "Regent’s University London",
  "Saskia Verhoeven": "New School of Psychotherapy and Counselling, London",
  "Nicholas Pryce": "Independent practice, London · UKCP reg.",
};

// References, per article. Keyed by slug: the featured OPEN article carries
// them, and the PAYWALLED one carries its own so the promise the gate makes
// — "the abstract and references are open to everyone" — is something a test can
// actually read on a signed-out page rather than a sentence nobody checks.
const CITATIONS: Record<string, string[]> = {
  "mourning-as-a-mode-of-attention": [
    "Bowlby, J. (1980). Attachment and Loss, Vol. 3: Loss. London: Hogarth Press.",
    "Husserl, E. (1928). Vorlesungen zur Phänomenologie des inneren Zeitbewusstseins. Halle: Niemeyer.",
    "Kübler-Ross, E. (1969). On Death and Dying. New York: Macmillan.",
    "Stolorow, R. D. (2007). Trauma and Human Existence. New York: Analytic Press.",
    "Worden, J. W. (2009). Grief Counseling and Grief Therapy (4th ed.). New York: Springer.",
  ],
  "the-unsayable-in-clinical-practice": [
    "Cavell, S. (1979). The Claim of Reason. Oxford: Oxford University Press.",
    "Merleau-Ponty, M. (1945). Phénoménologie de la perception. Paris: Gallimard.",
    "Wittgenstein, L. (1953). Philosophical Investigations. Oxford: Blackwell.",
  ],
};

/**
 * Two PDF renditions: one on an OPEN article, one on a PAYWALLED one.
 *
 * 🛑 WITHOUT THESE, FOUR BRANCHES ARE UNREACHABLE ON A DEVELOPER MACHINE:
 *
 *   · the paywall branch of `api/journal/galley/[id]` — a well-formed random
 *     UUID returns 404 from the `!g` branch, which looks like a passing test
 *     and touches nothing;
 *   · the article page's `canReadFull` branches that depend on
 *     `article.galleys` (the read panel, the download link in the rail), which
 *     screenshots are the only way to review;
 *   · anything asserting what a non-entitled reader gets from a rendition;
 *   · a rendition's provenance mark.
 *
 * ONE OPEN AND ONE PAYWALLED, because the gate is only observable when both
 * sides of it exist. Named by SLUG rather than picked by ordering: a
 * position-picked article silently changes identity the moment the seed grows.
 *
 * WRITTEN THROUGH `uploadGalley`, not inserted, so the row and the bytes are
 * made the way the pipeline makes them: a real object at the canonical key, a
 * real `size_bytes`, and a real PDF that opens.
 */
async function seedGalleys(): Promise<number> {
  // A script has no session; the service still wants an actor. Same shape and
  // same reason as seed-site-media.ts.
  const actor = { role: "superadmin" as const };

  const SLUGS = ["mourning-as-a-mode-of-attention", "the-unsayable-in-clinical-practice"] as const;
  const rows = await db
    .select({ id: journalArticles.id, slug: journalArticles.slug, title: journalArticles.title, access: journalArticles.access })
    .from(journalArticles)
    .where(inArray(journalArticles.slug, [...SLUGS]));

  for (const art of rows) {
    // provenance "generated": these stand for what the publishing pipeline
    // produces, which is what every rendition in the real corpus is.
    await uploadGalley(actor, art.id, "pdf", await galleyPdf(art.slug, art.title, art.access), "generated");
  }
  return rows.length;
}

/**
 * A seeded galley laid out as the first page of a real one: running head, title,
 * author, abstract, the opening of the text, folio.
 *
 * A genuine PDF rather than a `%PDF` string: the admin panel reports its size,
 * the rail links it, and "Download the current PDF" has to open something. A
 * fake would pass every row assertion and fail the one thing these exist for,
 * which is being looked at.
 *
 * 🛑 AND ABOVE 1,000 BYTES, WHICH IS WHY IT IS A PAGE AND NOT A LABEL. The
 * monitor's galley check (tests/monitor/live-readonly.spec.ts) refuses a PDF of
 * 1,000 bytes or fewer, since a real galley never is one and an error page served
 * as a PDF often is, and the gate runs the monitor against its own build
 * (scripts/dev/monitor-build.ts). The fixture looks like what the floor guards;
 * never lower the floor to suit it.
 */
async function galleyPdf(slug: string, title: string, access: string): Promise<Uint8Array> {
  const issue = ISSUES.find((i) => i.articles.some((a) => a.slug === slug));
  const seed = issue?.articles.find((a) => a.slug === slug);
  const issueMonth = issue ? monthYearKey(issue.published, "long") : "";

  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  if (seed?.authors.length) pdf.setAuthor(seed.authors.join(", "));
  pdf.setSubject(`${JOURNAL_TITLE}: seeded sample rendition`);
  const roman = await pdf.embedFont(StandardFonts.TimesRoman);
  const bold = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const italic = await pdf.embedFont(StandardFonts.TimesRomanItalic);

  const page = pdf.addPage([595, 842]); // A4, the journal's own trim
  const left = 64;
  const width = 595 - left * 2;
  let y = 790;

  // The standard fonts write WinAnsi only; anything outside it would throw
  // rather than draw, so a future seed edit with such a character degrades to a
  // placeholder instead of failing the whole seed.
  const safe = (text: string) => text.replace(/[^\x20-\x7E\u00A0-\u00FF\u2018\u2019\u201C\u201D\u2013\u2014\u2026]/g, "?");
  const lines = (text: string, font: typeof roman, size: number): string[] => {
    const out: string[] = [];
    let line = "";
    for (const word of safe(text).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    if (line) out.push(line);
    return out;
  };
  const block = (text: string, font: typeof roman, size: number, after = 6) => {
    for (const line of lines(text, font, size)) {
      page.drawText(line, { x: left, y, size, font });
      y -= size * 1.3;
    }
    y -= after;
  };

  if (issue) block(`${JOURNAL_TITLE} ${issue.volume}.${issue.number}: ${issueMonth}`, italic, 9, 18);
  block(title, bold, 18, 4);
  if (seed?.subtitle) block(seed.subtitle, italic, 12, 8);
  if (seed?.authors.length) block(seed.authors.join(", "), roman, 12, 16);
  if (seed?.abstract) {
    block("Abstract", bold, 11, 0);
    block(seed.abstract, roman, 10.5, 12);
  }
  // The opening of the text, as the first page of a real galley carries it.
  const opening = [...(seed?.bodyHtml ?? "").matchAll(/<p>([\s\S]*?)<\/p>/g)]
    .map((m) => m[1]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim())
    .slice(0, 2);
  for (const paragraph of opening) block(paragraph, roman, 11, 8);

  page.drawText(safe(`Seeded sample rendition · ${access} · dev data, not a real edition`), {
    x: left,
    y: 48,
    size: 8,
    font: italic,
  });
  page.drawText("1", { x: 595 - left, y: 48, size: 9, font: roman });
  return pdf.save();
}

/**
 * ONE ISSUE CARRYING A FULL-ISSUE PDF.
 *
 * Without a `pdf_file_key` the whole locked-full-issue block in
 * `journal/issues/[slug].astro` — the "included with membership, or buy this
 * issue" callout, the Buy button carrying the price, and the sign-in/join line
 * under it — never renders on a developer's machine, so it cannot be
 * screenshot, and 🛑 an e2e written against it would be VACUOUS AND LOOK GREEN:
 * every assertion about a block that never renders passes by absence.
 *
 * 🛑 THE PRICE IS NOT SEEDED HERE, because there is nothing to seed. There is no
 * `price_pennies` on `journal_issues`; the single-issue price is the global
 * `app_settings.journal_issue_price_pennies` (£25, set by migration 0040).
 *
 * ON THE LATEST ISSUE deliberately: `ea-36-2` is what `/journal` and `/account`
 * both select as the current issue, so one key makes the block reachable on
 * three screens rather than one. Named by SLUG, never picked by ordering — the
 * same rule as the galleys and the Archive Checker demo.
 *
 * ONE KEY GIVES BOTH SIDES OF THE GATE, so a second issue would prove nothing.
 * The branch turns on the READER (`hasReadAccess`), not on the issue: a member
 * gets "Download full issue (PDF)", and anonymous and lapsed readers get the
 * locked block.
 *
 * WRITTEN THROUGH `putObject` at the canonical key, the same call and the same
 * key shape `services/journal-import.ts` uses for a real issue. A hand-inserted
 * key pointing at nothing would satisfy `pdfFileKey &&` and 404 on the download.
 */
async function seedIssuePdf(): Promise<number> {
  const SLUG = "ea-36-2";
  const [issue] = await db
    .select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number, title: journalIssues.title })
    .from(journalIssues)
    .where(eq(journalIssues.slug, SLUG))
    .limit(1);
  if (!issue) return 0;

  // A genuine PDF, not a `%PDF` string: "Download full issue (PDF)" has to open
  // something. Two pages so it reads as a bundle rather than a stray sheet —
  // the real ones are the whole issue.
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.TimesRoman);
  const label = `${JOURNAL_TITLE} ${issue.volume ?? "x"}(${issue.number ?? "x"})`;

  const cover = pdf.addPage([595, 842]); // A4, the journal's own trim
  cover.drawText(label, { x: 64, y: 742, size: 22, font });
  cover.drawText((issue.title ?? "").slice(0, 60), { x: 64, y: 706, size: 14, font });
  cover.drawText("Seeded sample full-issue PDF. Dev data, not a real edition.", { x: 64, y: 674, size: 11, font });

  const contents = pdf.addPage([595, 842]);
  contents.drawText("Contents", { x: 64, y: 742, size: 16, font });
  contents.drawText("The seeded articles for this issue appear in the table of", { x: 64, y: 710, size: 11, font });
  contents.drawText("contents on the issue page. This file stands for the bundle.", { x: 64, y: 692, size: 11, font });

  const key = `journal/issues/${issue.id}/issue.pdf`;
  if (!(await putObject(key, await pdf.save(), "application/pdf"))) return 0;
  await db.update(journalIssues).set({ pdfFileKey: key }).where(eq(journalIssues.id, issue.id));
  return 1;
}

export async function seedJournal(): Promise<{ issues: number; articles: number; galleys: number; issuePdfs: number }> {
  const existing = await db.select({ id: journalIssues.id }).from(journalIssues).limit(1);
  if (existing.length > 0) {
    // 🛑 ALL-OR-NOTHING, SO SAY SO. One issue row is enough to skip the whole
    // function, so a database seeded by an older version of it never gains what
    // was added since, and the summary's "0 issues / 0 articles" cannot tell
    // "already there" from "missing".
    // journal-paywall-body.spec.ts's vacuity guard catches the absence; this
    // line names the CAUSE when it happens.
    //
    // No --force flag: re-running this function over live rows would double
    // the authors (they have no natural unique key, which is the reason for
    // the skip). The repair is a clean rebuild, which is what this prints.
    console.warn(
      "Seed: journal SKIPPED — an issue already exists, so no issues, articles, galleys or full-issue PDF were written.\n" +
        "  If this database predates any of those, it will not have them and no later seed will add them.\n" +
        "  Rebuild to get them: bun run test:db:clean --mine --drop && bun run db:worktree",
    );
    return { issues: 0, articles: 0, galleys: 0, issuePdfs: 0 };
  }

  // Authors: one row per distinct name across all articles.
  //
  // 🛑 THEY CARRY THE MIGRATION'S IDENTITY KEY, because the real ones do. Every
  // author on prod came in from OJS as `ojs:author:<slugged-name>` and the whole
  // author register turns on that key — a rename recomputes it, a merge
  // redirects it (services/journal-authors.ts). Without it the register has
  // nothing to work on locally.
  const names = [...new Set(ISSUES.flatMap((i) => i.articles.flatMap((a) => a.authors)))];
  const authorRows = await db
    .insert(journalAuthors)
    .values(names.map((name) => ({ name, affiliation: AFFILIATIONS[name] ?? null, sourceRef: ojsAuthorKey(name) })))
    .returning({ id: journalAuthors.id, name: journalAuthors.name });
  const authorId = new Map(authorRows.map((r) => [r.name, r.id]));

  // Sections (global, shared across issues) so the Type facet on the public
  // archive has values — incl. "Book Reviews" for the facet/deep-link e2e.
  const sectionRows = await db
    .insert(journalSections)
    .values([
      { title: "Editorial", position: 0 },
      { title: "Articles", position: 1 },
      { title: "Book Reviews", position: 2 },
    ])
    .returning({ id: journalSections.id, title: journalSections.title });
  const sectionId = new Map(sectionRows.map((r) => [r.title, r.id]));
  const sectionFor = (idx: number, total: number): string =>
    idx === 0 ? "Editorial" : idx === total - 1 && total > 2 ? "Book Reviews" : "Articles";

  let articleCount = 0;
  for (const iss of ISSUES) {
    const [issueRow] = await db
      .insert(journalIssues)
      .values({ slug: iss.slug, volume: iss.volume, number: iss.number, title: iss.title, publishedAt: new Date(iss.published) })
      .returning({ id: journalIssues.id });
    const issueId = issueRow!.id;

    for (let ai = 0; ai < iss.articles.length; ai++) {
      const a = iss.articles[ai]!;
      const [artRow] = await db
        .insert(journalArticles)
        .values({
          issueId,
          sectionId: sectionId.get(sectionFor(ai, iss.articles.length)) ?? null,
          slug: a.slug,
          title: a.title,
          subtitle: a.subtitle ?? null,
          abstract: a.abstract ?? null,
          bodyHtml: a.bodyHtml ?? null,
          doi: a.doi ?? null,
          access: a.access,
          publishedAt: new Date(iss.published),
        })
        .returning({ id: journalArticles.id });
      const artId = artRow!.id;
      articleCount++;

      await db.insert(articleAuthors).values(
        a.authors.map((name, idx) => ({ articleId: artId, authorId: authorId.get(name)!, position: idx })),
      );

      const refs = CITATIONS[a.slug];
      if (refs) {
        await db.insert(citations).values(refs.map((rawText, idx) => ({ articleId: artId, position: idx, rawText })));
      }
    }
  }

  // Reported in the seed's summary line, so their absence shows.
  const galleyCount = await seedGalleys();
  const issuePdfCount = await seedIssuePdf();

  // Archive Checker demo state (the real reviews import from OJS via
  // scripts/migrate/import-archive-reviews.ts): one clean approval — on an
  // article with a real bodyHtml, so the hash baseline is exercised — one open
  // problem report (feeds the admin queue), and one stale approval (its
  // content hash no longer matches the body → back to unchecked).
  //
  // Named by slug, never picked by ordering: an ordering reassigns all three
  // roles the moment another article gains a body.
  const REVIEW_DEMO = {
    approved: "mourning-as-a-mode-of-attention",
    needsFix: "after-protocol",
    stale: "attunement-as-method",
  } as const;
  const seeded = await db
    .select({ id: journalArticles.id, slug: journalArticles.slug, bodyHash: journalArticles.bodyHash })
    .from(journalArticles)
    .where(inArray(journalArticles.slug, Object.values(REVIEW_DEMO)))
    .orderBy(asc(journalArticles.slug));
  const bySlug = new Map(seeded.map((r) => [r.slug, r]));
  const approved = bySlug.get(REVIEW_DEMO.approved);
  const needsFix = bySlug.get(REVIEW_DEMO.needsFix);
  const stale = bySlug.get(REVIEW_DEMO.stale);
  if (approved && needsFix && stale) {
    await db.insert(archiveReviews).values([
      { articleId: approved.id, reviewerName: "Seed Reviewer", decision: "approved", contentHash: approved.bodyHash },
      {
        articleId: needsFix.id,
        reviewerName: "Seed Reviewer",
        decision: "needs_fix",
        comment: "Demo problem report: page numbers missing from the PDF header.",
        contentHash: needsFix.bodyHash,
      },
      { articleId: stale.id, reviewerName: "Seed Reviewer", decision: "approved", contentHash: "seed-stale-approval-hash" },
    ]);
  }

  return { issues: ISSUES.length, articles: articleCount, galleys: galleyCount, issuePdfs: issuePdfCount };
}

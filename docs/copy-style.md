# Site copy: ground rules

Applies to all public-site copy (`src/pages`, `src/components`), **the admin UI (`src/admin`)**, and any prose written for the society. Write like a thoughtful person, not a content engine. Read it aloud before committing; if it sounds like a press release or a chatbot, rewrite it.

## 🛑 HARD RULE: no standfirsts, no selling the screen back to the reader

**Default to NO explanatory paragraph under a heading. Nothing beats filler.**

A line only earns its place if the reader could not have known it and can act on it.
Everything else — restating what the section obviously is, listing the features on
it, telling people how useful it will be — adds nothing and costs trust in the rest
of the interface.

Fails the test (all real, all deleted):

> ~~"Answers to the questions that otherwise mean an afternoon of cross-referencing.
> Every figure downloads as CSV, and membership rows open the people behind them."~~

Nobody arriving at Reports needs telling what a report is, that a Download CSV
button downloads a CSV, or that this will save them time. Staff know their own job.

Passes: a caveat attached to the thing it qualifies — *"Counts every membership
record, including lapsed and cancelled"*, *"Cancelled tickets are excluded from
every column"*. Those change how a number is read.

**The test before writing any line of UI prose:** what does the reader now know that
they didn't, and what will they do differently? If there is no answer, delete it and
ship the screen without it. Put genuine explanation on the specific thing it's about
— the item's own one-line summary, or a note beside the figure — never as a preamble
to a whole page.

It has been raised more than once. Treat a standfirst as a defect, not a style
preference.

## 🛑 HARD RULE: under or beside a control, NOTHING

**No note, hint, qualifier or reassurance under a field, a tick-box or a button.
The label names the field; the error names the mistake afterwards.**

The rule is a sweep: patronising copy goes, with only hard-earned exceptions. It
applies identically to the public site, the account pages, the onboarding wizard
and the admin.

The four kinds it names, with the lines that earned the ban:

| Written | Why it went |
|---|---|
| "Tick only what you are sure of. A wrong tick sends someone on a journey they cannot complete." | Tells the reader how to behave. The reason was real; the sentence was still patronising. Fix the option labels instead. |
| "Pronouns · optional, leave blank if you'd rather not" | Says what is optional. Blank is already the opt-out. |
| "Just M1, the first part of your postcode." | Explains what the reader can see. |
| "Card payment is secure. You can cancel any time from your account." | Reassurance, under the button. |
| "Email · you sign in with this" | They are signing in with it. |

**Three things survive, and nothing else:**

1. **Consent wording the reader must see before ticking** — the scope of a
   marketing consent, a Gift Aid declaration, the equality-monitoring
   anonymous/aggregate/not-withdrawable lines, the right to withdraw named where
   consent is taken.
2. **A hard limit the field enforces, written INTO the label** — "Languages · up
   to 3", "Allow up to 4 tickets per booking". In the label, never under it.
3. **The anti-phishing line under the button on `/welcome` and
   `/welcome/<token>`**: "We will never email you asking for a password. If a
   message asks you to send or confirm one, it is not from us." It is the
   welcome email's assurance, on the pages that email leads to, where a
   suspicious reader will be. No other screen carries a warning under a
   control.

**Placeholders:** an example VALUE stays ("AB1 2CD", "Clapham practice", "e.g.
£70, or £60–£90"). A placeholder that instructs is cut ("Start typing a
country…", "Optional: how you found the setup"). So is "(optional)".

**Tooltips are worse than either option**, not a compromise: a `title=` on a
button is undiscoverable, keyboard-invisible, and still a sentence explaining a
control. Delete it, or fix the control.

**Where a note is carrying a real fact, fix the control** — a better label, a
better default, an inline example value. Rationale belongs in a code comment,
never on screen. And a caveat attached to a FIGURE is a different thing and
still passes: "Counts every person with a membership, including lapsed and cancelled".

## A control that opens another site is a link

A control that only opens another site is a link with the ↗ mark (`&nbsp;↗` in an
`aria-hidden` span), never a button; a button says it does something on this site.
Handing off to finish an action the member started (paying at Stripe Checkout, adding a
card, confirming a payment on Stripe's invoice page) is an action and stays a button.

## 🛑 HARD RULE: a dialog lists FILES, not themes — and never editorialises

Every time an export or download dialog has been written here, the first draft
described the *idea* of the contents and reassured the reader about it. Every
time, it has had to be deleted. The rule is written down so the next dialog
starts from it.

**What a dialog for a file must contain, and nothing else:**

1. **The shape of the artefact**, once: "One zip, about 585 MB".
2. **A list of what is in it, named the way it appears** — `members.csv`,
   `file-manifest.csv`, `reference/*.ndjson`, "PDF, JATS XML and HTML per
   article" — each with at most a half-line saying what it is for.
3. **Only the exclusions that change what the reader does next**, one line each.
4. **The control**, and its confirmation if the act warrants one.

**Banned outright, with the actual examples that earned the ban:**

| Written | Why it went |
|---|---|
| "A complete copy of the membership leaves Harbour, and stays accurate long after the Society can correct or erase any of it." | Editorialising about a risk the reader did not ask about, in the place they came to press a button. |
| "Two downloads: the catalogue as spreadsheets, and the article files themselves. Neither needs access to the server." | Explains an architecture the reader should not have to hold. If the split needs a sentence, fix the split — and it did. |
| "This takes a few minutes — you can leave the page." | The button already says it, and it was false: seven seconds. |
| "Keywords are the only thing left out — Harbour has no field for them, and they are inside the JATS files." | Says a thing is missing and then that it is present. Worrying and self-contradicting. |
| "Page ranges, recovered from the JATS" | Provenance is narrative. The reader wants "page ranges". |
| "Deleted in 7 days — prepare it again whenever you need it." | The second clause instructs; the button next to it already is the instruction. |
| "Build a new one." | Same. |
| "Every issue and article" | A theme, not a file. Tells nobody what opens in what. |
| "Export the membership **database**" | Names a format it deliberately is not — "database" reads as a SQL dump. |

**The test before shipping any of it:** read each line and ask *what does this
change about what the reader does next?* If the honest answer is "nothing, it
just makes them feel informed", delete it. Reassurance, provenance, architecture
and restatement all fail that test.

**Invented vocabulary is the same defect.** "Catalogue" appeared in a dialog for
a day, naming a concept that exists nowhere else in Harbour, in the product or
the database. If a word is not already on screen somewhere else, it needs a
reason stronger than "it read nicely".

## HARD RULE: don't make me read

Steve Krug, *Don't Make Me Think*. The whole book applies to the admin, not just
the public site. Four things from it that we keep breaking:

**Self-evident beats explained.** If a control needs a sentence under it, the
control is wrong. Fix the screen, not the caption.

**Nobody reads. Everybody scans.** Staff arrive mid-task looking for one thing.
Prose is scenery they skip on the way past, so a paragraph carrying a fact they
need is a fact they will miss.

**"Get rid of half the words on each page, then get rid of half of what's left."**
Krug means it literally. Delete before you tighten: the question is never "how do
I say this better", it is "does this need to exist".

**Happy talk must die.** Welcome text, instructions nobody asked for, and
reassurance that nothing bad will happen. All three are the writer being helpful
at the reader's expense.

Deleted from the admin, all written to be helpful:

> ~~"Reinstating brings the record back and nothing else. The directory listing
> and any mailing subscriptions stay off, both were consent, and consent doesn't
> resume because a filing state changed."~~

> ~~"It is kept in full, staff can still find, read and export it."~~ They are
> looking at the record.

> ~~"Archiving files a record away without deleting it."~~ Defending the feature
> against a fear nobody had.

Two more Krug points worth holding on to. People **satisfice**: they click the
first thing that looks plausible, so a label has to be unambiguous rather than
clever. And **conventions are free**: a familiar pattern needs no explanation,
which is the cheapest way to delete words.

## Voice

- Plain English. Short words over long. Cut every word that does not earn its place.
- Specific over abstract. Use names, scenes, numbers, concrete detail. Show, don't tell.
- British spelling. "the Society" (the organisation's own short name from site configuration), never a bare acronym as the subject.
- Have a point of view, but make the facts carry it. No epithets doing the work the facts should.

## Banned: the AI-slop tells

- **Throat-clearing openings.** "X did not appear from nowhere", "It is worth noting that", "In a world where…". Start with the substance.
- **Grandiose / flowery labels.** "towering ancestor", "a testament to", "rich tapestry", "characteristic dark wit", "pivotal moment". Delete the epithet; state the thing.
- **Significance-inflation.** "marking a pivotal moment", "underscores its importance", "stands as a symbol of".
- **Negative parallelism.** "not just X, but Y"; "it isn't about X, it's about Y"; tailing "…, not the other".
- **Rule-of-three padding.** Forced triples of adjectives or clauses for rhythm.
- **Vague attribution.** "experts say", "many believe", "it is often said".
- **Copula-avoidance.** "serves as", "boasts", "stands as" where "is" / "has" is meant.
- **Generic upbeat conclusions.** "exciting times lie ahead", "the future looks bright".

## 🛑 HARD RULE: no em dashes in prose a member reads

Not "sparingly" — **none**. This page said "allowed, but sparingly" until 2026-08-26, and sparingly is unenforceable: the count crept to 92 across the account pages, the onboarding forms, the booking island and the shared vocabulary in `src/lib/`, one reasonable-looking sentence at a time.

Rewrite each one the way design notice §99 did when it swept them out of every artboard: a full stop, colon, semicolon, comma, brackets or a middot, chosen case by case. A paired dash around an aside is what brackets are for.

**Symbolic uses keep the glyph**, because there the dash is not punctuation, it is the content:

- the empty-cell mark, for a field with nothing in it (`provider ?? "—"`, an empty `<option>`);
- the same mark inside a figure — `— / 150` where no count exists yet;
- the dash opening a list item, which is the bullet on a `list-none` list (the journal contents lists on `/account` and the homepage).

Comments keep theirs too. §99: "code comments and the notices above keep their history as written."

Two tests enforce this, and between them they cover everything a member reads. [`tests/unit/system-email-templates.test.ts`](../tests/unit/system-email-templates.test.ts) checks recipient-facing email copy; [`tests/unit/em-dash-prose.test.ts`](../tests/unit/em-dash-prose.test.ts) checks the screens — every `.astro` page outside `pages/admin/`, `components/site/**`, the member islands in `components/`, `layouts/**`, and the `src/lib/` vocabulary those import. It strips comments before it looks, and exempts the symbolic forms by pattern. **A new exemption is a pattern or an annotated entry naming its reason, never a skipped file.**

The admin is out of its scope. Everything else on this page still applies there.

## Don't repeat what lives elsewhere

If something has its own page (the constitution, the committee, policies), don't restate it verbatim. Say what it means in your own words and link to it. A page should add something, not echo another.

## Longer / feature pages

Earn the attention. Open on something concrete. Vary the rhythm of sentences and paragraphs. Pull the best real lines out as pull quotes. Break prose up with structure (sub-heads, callouts, images, a timeline) so it reads like a magazine feature, not a wall of text.

**One article is one piece.** Don't wrap each paragraph or block of a continuous article in its own full-width bordered `<section>`. A full-width rule (`border-b border-border`) separates genuinely distinct content blocks (a landing page's hero vs its panels), not the parts of one flowing piece — chopping an article into a divider after every block reads as boxed-in and fights pull quotes that carry their own rule. Inside an article, make rhythm with whitespace, sub-heads, and the occasional pull-quote rule or tinted panel.

### Feature-page layout (lessons learned building `/about/history`)

- **Consistent, modest vertical rhythm.** Don't give every `<section>` a large top *and* bottom padding (`py-16` both sides stacks to ~128px gaps). Use one modest value (≈`py-6 md:py-8`); the gap between blocks should be a bit more than between paragraphs, not a chasm.
- **Images beside text: float, don't grid.** Float the image right and let the prose wrap (`md:float-right md:ml-7 md:w-[260px]`, with a clearfix `after:clear-both after:block after:content-['']` on the prose container). A rigid two-column grid traps an L-shaped gap whenever the image and text columns differ in height — which they almost always do. On mobile drop the float (`md:`-only) so the image becomes a centred block in the flow.
- **Never put a photo and a pull quote next to each other.** An image immediately above/below a quote reads as clutter. Keep a paragraph of prose between every image and every pull quote — reorder or add a short buffer paragraph if you must.
- **One pull-quote treatment, used consistently.** Pick a single style (e.g. centred, top-ruled) and use it for every quote. Three different quote styles on one page looks haphazard, not "varied".
- **Distribute features across the piece.** Spread images and quotes through the whole article rather than clustering them in one half.

### Images and quotes: provenance

- **Quotes must be real and cited.** Verify every pulled quote verbatim against its source — don't paraphrase inside quotation marks. Cite it on the page (for the journal: title, *Existential Analysis* vol.issue (year), pages; pages live in the galley JATS `<fpage>`/`<lpage>`, not the DB).
- **Licensed images carry obligations.** CC BY-SA needs a visible credit (author + licence, linked) and is cleanest shown in colour/unmodified. Never caption decorative stock as a real person or place — and check the subject is actually the right one (there are two Kingsley Halls; the Laing one is in Bow, not Bristol).

### Before you ship

Screenshot the rendered page at **desktop and mobile widths** and look at it — don't declare a layout done from the markup alone. (Playwright against the deployed URL works: `chromium.launch()` → `page.goto(url)` → `page.screenshot({fullPage})`.)

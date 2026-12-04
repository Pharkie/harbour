# Facet rails — house rules

Faceted filtering appears on both the **public site** (the SSR "Find a therapist"
directory and the journal archive) and in **Harbour admin** (the React list views:
members, articles, donations, events…). It's one app (Astro + Bun) sharing the same
services, types, auth and CSS design system: the public pages are server-rendered
for SEO, speed and no-JS resilience, while the admin is a React island *within that
same app* for app-grade interactivity (D1). Astro and React components aren't
interchangeable, so a UI element used by both — like a facet rail — is rendered
twice; this module is how the two share the *logic*, so the rules can't drift apart.

## The rules

1. **A left rail of checkbox groups, each with a live count.** Counts are dynamic:
   each option's count reflects the *other* active facets (eBay-style), so you can
   see what a refinement would yield before making it.
2. **Long-list cap — `FACET_LIMIT = 10` by default.** Any option list over the cap
   — a facet rail OR an **edit-form checkbox group** — shows at most that many
   options, then a **"More (N)"** expander reveals the rest, so a long list (e.g.
   Languages: 25) can't run off the bottom. **Ticked options past the cut stay
   visible**, so a selection is never hidden. This applies **front and back end**:
   the public/admin facet rails, *and* the member self-service profile form
   (`CheckboxGroupCapped.astro`), all go through the same `facetView`.
   (`facetView` does the split; `liveFacetOptions` drops zero-count, unticked
   options — facet rails only, forms show every option.)

   **The cap and the order are per instance**, because one rail's balance is not
   another's. `facetView(options, { open, limit, minHidden })`; the public
   `FacetGroup.astro` takes the same as props, plus `sort="count"`.

   🛑 **The expander has to earn the row it costs.** It occupies the slot an
   option would have used, so **"More (1)" and "More (2)" are worse than showing
   the one or two options** — `minHidden` is the floor on how many it must hide to
   render at all, and it is measured *after* ticked overflow options are pulled
   back up. Default 1 (any overflow); the directory sets 3.

   🛑 **A FACET RAIL SHOWS THREE PER GROUP, NOT TEN, front and back end.**
   `/find-a-therapist` went to three (four for "Works with"
   and "Services offered") because at ten its rail ran roughly three times the
   height of its own results column. **The admin rails follow it**: the same filter rules apply to People on the back
   end as to Find a therapist on the front end, after People's Country
   group listed ten countries beside four other groups that were all under the
   cap anyway. `ADMIN_FACET_VISIBLE` in `src/admin/ListLayout.tsx`.

   **`minHidden: 3` travels with it, and is what stops three being a
   regression.** A group of five or fewer still shows everything, so lowering the
   cap does not put a "More (1)" on every four-option group. This is why the
   change was invisible on every People group except Country.

   Both rails also sort **by count, descending, A→Z to break a tie** rather than
   by option-list order — the sort runs before the split, so the tail behind
   "More" continues the order. **The directory's Setting group is the
   exception**: In person, then Online, because a dependent group hangs under
   In person (rule 8) and must not move with the counts.

   **The profile form keeps `FACET_LIMIT`** (`CappedChecks.tsx`,
   `CheckboxGroupCapped.astro`): a form is not a rail, nobody is scanning it
   against a results column, and hiding a member's own options behind an expander
   is a different trade. The drawn spec (design-source canvas 01, "ten per group")
   is deliberately overridden for the rails — logged in
   `design-source/FEEDBACK-from-claude-code.md`.
3. **Drop what isn't a useful filter.** A zero-count, unticked option is hidden; a
   group with ≤1 usable option doesn't render at all — with one option there is
   nothing to choose between, so the control filters the list down to what the
   reader can already see. Both rails ask `facetGroupRenders` (`src/lib/facets.ts`)
   rather than spelling the test twice.
   🛑 **A GROUP HOLDING A TICK ALWAYS RENDERS**, however few live options it
   has: a filter you cannot see is a filter you cannot clear. People is the
   case: Category "Member" ticked beside an Attended tick left the tick as
   Category's one live option (every attendee is a member), and the ≤1 rule
   took the group off the rail while the list stayed members only.
   🛑 **A WORK QUEUE IS EXEMPT, AND RENDERS ON ONE** (`workQueue`, added
   2026-09-06). The rule's reason is an argument about *filtering*, and a queue is
   not there to filter — it is there to say *there is one waiting*. People's
   **Applications** group is the case: on the real membership a single applicant
   left one live option, so the group vanished, and the membership secretary's own
   queue was invisible on the screen built for her — hardest to find exactly when
   it was shortest. Zero still hides it; zero is the honest "nothing waiting", and
   a control reading nought has to be explained. **Claim the exemption only for a
   group somebody works FROM**, not for one that is merely important.
   **And each group sets its own threshold for existing.** `/find-a-therapist` gives most
   groups `MIN_FACET_COVERAGE = 5`, so a dimension members have barely filled in
   stays hidden and reappears on its own as they self-service. Four groups pass
   **1** instead — Languages, Areas of experience, Fees and concessions, and
   Access — because they are the rare-and-decisive filters: somebody who needs a
   hearing loop, a low-cost place, a signing therapist or one with refugee
   experience needs to find the ONE member who offers it, and hiding the option
   until five do hides the answer from the person the filter was built for.
   🛑 **Find a therapist's groups combine two ways**
   (docs/find-a-therapist-spec.md, 4.1 to 4.3), and keep the ≤1 rule: London's
   Country group, United Kingdom alone, does not show. With no
   group left the page drops its rail, and a phone its Filters button.
   Country means either; every other group means both, Accreditation included
   (UKCP and BACP means both). A both-group's number is the list
   ticking it gives, never more than the list; a country's is its own
   therapists, never added up; a ticked option shows no number (`FacetGroup`'s
   `tickedCount={false}`); an option nobody in the list holds is not returned
   at all unless ticked (`facetDirectory`).
4. **Mobile.** The rail collapses into a "Filters" disclosure on small screens and
   is the always-open rail at `lg`. Public: a `<details class="facets">` that ships
   `open` (so it works with no JS and desktop is always the rail) with a small
   `SiteLayout` script collapsing it below `lg`. Admin: the `ListLayout` sidebar
   collapses behind a "Filters" toggle below `lg`, always shown at `lg`.
5. **Keyboard + no-JS.** Everything is operable by keyboard. On the public site it
   works with no JavaScript: facets are query-string-driven (every view is a
   shareable URL), and the "More" expander is a nested `<details>`.
6. **Every group is `role="group"` with its `aria-label` set to its title.** A
   rail was an unnamed run of checkboxes to a screen reader, and a facet's title
   and one of its options can be the same word — "Gift Aid" is both on the
   Payments list — so without the label there is no way to ask for one and not
   the other, in a test or with a keyboard.
7. 🛑 **An admin facet that a LINK has to set lives in the URL — and its state
   still lives in `useState`, in that order.** The Payments list's Kind facet is
   the case: the member record's totals link to `?kind=donation`, so the URL has
   to carry it. Reading `checked` straight off the URL was measured lagging its
   own click by ~50ms, because `setSearchParams` is a navigation and React
   re-renders the box back to its old value before it lands — so unticking a
   facet put the tick back and then took it away again. **State is the render
   source, the URL is the durable copy, and an effect follows the URL when it
   changes from outside** (a link in, Back/Forward). The other five facets on
   that rail are plain state and commit in the same batch as the click; a
   URL-backed one has to look identical.

8. **A DEPENDENT group is offered only while its parent option is ticked, and
   its ticks go when the parent's does.** People's **UK nation** group (England /
   Scotland / Wales / Northern Ireland / "No postcode") exists
   only while **United Kingdom** is ticked in Country, because outside the UK
   there is no nation to ask about; unticking the UK removes the group AND
   clears its ticks, for the reason the Payments list learned about Fund: a
   filter you cannot see is a filter you cannot clear. Inside the group it is an
   ordinary group — same counts, same cap, same predicate
   (`lib/people-filter.ts`, `nations`). 🛑 **A dependent tick narrows its
   PARENT'S portion of the result and nothing else**: a nation applies to UK
   members only, and a member outside the UK answers to the Country tick as
   before. The first cut scoped the whole result to the UK, which zeroed every
   other country's count and left the Country group with one option; rule 3
   now keeps a group holding a tick on the rail, so that cannot hide the UK
   tick any more, but the scoping would still be wrong: Ireland ticked beside
   Wales adds the Irish members it promised rather than nobody. The People map's nations
   layer follows the same tick, and its badges carry the rail's counts.

   **The public rail has one: Access, under Setting's "In person"** on
   `/find-a-therapist` ([`setting-and-access.md`](setting-and-access.md)).
   Every access option describes a building, so it is the in-person half of
   Setting. It is drawn INSIDE the Setting group, beneath the In person row
   (`FacetGroup.astro`'s `nestUnder` and `nested` slot), and the no-JS rail
   needs the same behaviour without a script: CSS `:has()` hides the group
   while In person is unticked, so ticking the box reveals it at once, and a
   browser without `:has()` shows it throughout. The server is what makes that
   safe: `accessInEffect()` drops Access ticks without an In person tick, which
   is also how a box left ticked under the hidden group stops filtering. The
   same narrowing rule holds: In person + Step-free + Online gives the step-free
   in-person members and every online one. An Access count is "in-person
   members with this feature", whatever Setting holds, so it reads the same the
   moment the group appears.

   **Country also offers "Not placed"** (`NOT_PLACED`, `lib/people-filter.ts`,
   2026-09-06): a member whose postcode or town is NOT on the map — an OR beside
   the countries, since the same member still files under the country they
   typed — so the secretary can reach the rows of the "Addresses that could not
   be placed" report from the list. Zero hides it like any option.

9. **A group that grows without end carries a search** (`search` on the admin
   `FacetGroup`; People's **Spoke at**, which gains an option with every event
   a speaker is tagged on). The box is drawn only while the group has more
   options than it shows, the same test as the "More (N)" expander, so a short
   group never carries an empty box. Every word typed must appear in the label,
   ignoring case and accents (`facetSearch`, `src/lib/facets.ts`); a ticked
   option stays whatever is typed, and the cap applies to what is left.

## 🛑 A folder tree is NAVIGATION, not a facet

Website → Files has a folder tree in its rail, and it is **not** a facet group.
One place is selected at a time, like Finder; the facets below it (Type, Usage)
are the multi-select tick-boxes this document describes.

It was drawn as though it were one — same kicker, same size, same right-aligned
counts, same rail — and a reviewer read it exactly that way: folders down the left that
are just filters, as if all files were still shown. So the tree now renders in `ListLayout`'s **`tools`** slot,
above the Filter rule, with a folder on every row; the list carries a breadcrumb
and subfolder rows you click into; and search deliberately ignores the selected
folder and says so in the trail.

**Don't convert it to a `FacetGroup`, and don't move it back under the Filter
header.** Multi-select folders was tried and rejected. If
another list ever grows a hierarchy, copy this shape rather than the facet one.

## Where it lives

- Shared logic + the `FACET_LIMIT` constant — `src/lib/facets.ts`.
- Public renderer — `src/components/site/FacetGroup.astro`, used by
  `src/components/site/DirectoryPage.astro` and `src/pages/journal/index.astro`.
- Admin renderer — `FacetGroup` in `src/admin/ListLayout.tsx`.

When you add a facet anywhere, render it through these — don't hand-roll a new
option list, and don't re-implement the cap or the dynamic counts.

**The option list itself belongs in a client-safe `src/lib/*.ts` module**, never
in the page, the service or `src/admin/data.ts`: `member-options.ts` for the
"you work with" axes, accreditations and languages; `directory-fields.ts` for
fees and concessions, access, areas of experience and the two training lists. One list drives the form's
tick-boxes, the stored value and the facet, which is why they cannot drift.

**A derived option is derived once.** "Offers concessions" is computed rather
than stored, and the same function does it for the FILTER and for the COUNT — a
facet whose count promises 308 and whose filter delivers 291 is worse than no
facet. So is a dependent group's narrowing: `settingsOf` filters Setting and
counts it. See `feesOf`, `settingsOf` and `accessOf` in `services/directory.ts`,
and the test in `tests/unit/directory.service.test.ts` that ticks every option
and checks the number that comes back is the number that was promised.

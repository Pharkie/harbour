# Engineering conventions

The detail behind the one-line rules in [`CLAUDE.md`](../CLAUDE.md). Read the
section you are about to touch; each is self-contained. `grep -n '^## '
docs/conventions.md` lists them. Every rule marked 🛑 exists because ignoring it
broke something that looked fine.

## TypeScript strict

No `any` without an `// eslint-disable` and a comment saying why.

## Comments record state, not history

A comment says what the code does, or why it must be so, now. No dates, no
"after the incident" narratives, no names. Git and pull request descriptions
hold history.

## API-first, layered (service vs transport)

All database access and business logic live in the **service layer**
(`src/services/`): the only place that imports the database client or writes
Drizzle queries, and where invariants and authorisation are enforced. A thin
**REST layer** (`src/pages/api/**`) wraps the services (validate, authorise,
serialise) for out-of-process consumers: the admin app in the browser and
external integrations. Astro pages call services in-process, never over HTTP.
Never write an inline database query in a page, handler or component.

## 🛑 `/api` is default-deny for a signed-out request

`src/middleware.ts` refuses a signed-out request to any `/api/` route not listed
in `src/lib/public-api.ts`: a 403 for a fetch, a redirect to sign in for a
browser. A new route that a visitor with no session must reach (a webhook, a
public form, a token link) needs its line there, by method; a member's or
staff route needs nothing. Each route still makes its own check behind the
wall. `tests/integration/api-default-deny.integration.test.ts` asks every route
signed out and fails on a stale entry.

## 🛑 An upload route authorises BEFORE it reads the body

The service's own check cannot run until `await request.formData()` has
buffered the whole upload, so on its own it lets an unauthorised request cost a
full body read first. Every handler under `src/pages/api/**` that lifts a
`File` out of a request calls a gate above the body read: an `assertSection(...)`
where the section is knowable from the session, `assertSignedIn(...)` where the
real rule is ownership of a row the form has yet to name.
`tests/unit/multipart-authz-chokepoint.test.ts` enforces it and lists the
recognised forms; add a form there deliberately rather than inventing one the
scan cannot see.

## Shared vocabulary lives in client-safe `lib/`

Anything used by both the server-rendered site and the admin's React islands
(option lists, label and colour maps, status derivations, formatters, the facet
rules) lives in a pure `src/lib/*.ts` module with no database, environment or
service imports. The admin's `src/admin/data.ts` is a client bundle and cannot
import `src/services/**`, so the canonical copy sits in `lib/`; the service
re-exports it and the admin imports the same one. Never hand-copy an option
list, label map or formatter into `data.ts`: copies drift. See
`facets.md` for a worked example.

Where several people add rows to one registry, each area has its own file
(`lib/mcp-tools/`, `lib/agent-parity/`, `lib/audit-actions/` and
`tests/unit/staff-actions/` each hold `<area>.ts`), merged by the module callers
import. No document keeps a hand-written total.

## Drizzle migrations

Migrations live under `src/db/migrations/` and are **hand-written**
(`bun run db:generate` is guarded and errors on purpose). Start one with
`bun run db:new <snake_case_name>`, write the SQL and mirror the change in
`src/db/schema/`. Names are a UTC timestamp, not the next number.

🛑 **A migration must leave the previous app version working.** Migrations run
first and the app restarts afterwards, so the old code briefly serves the new
schema, and a failed health check restarts that same old image against the same
new schema. Rolling the code back is a restart; the migration has already run
and most cannot be reversed. Down-migrations do not help: one that has never
been executed is fiction.

So: **additive in one release; destructive split across two.** Add the new
column and write to both, then read the new one, then drop the old one in a
later release once nothing reads it. "Later" means once the first release is the
one running, not merely published, and a data move the previous version cannot
read counts as destructive too. A destructive change is not forbidden, but
it says why it is safe, in the file:

```sql
-- EXPAND-CONTRACT: nothing reads this column; added and unused in the previous release.
alter table members drop column nickname;
```

A test over the migrations (`src/db/migration-contract.ts` holds the rules)
flags, unless the file carries the comment: a drop of a column, table, type,
constraint, index, view, function, trigger, sequence, schema, policy, default or
identity; a rename (an index's excepted); `SET NOT NULL`; a new constraint or
unique index; a column type change; `ADD ... NOT NULL` with no default. A table
created in the same migration is exempt from the constraint, index and NOT NULL
cases, and a view, function or trigger dropped and created again is no drop.
It is a reader of SQL that catches honest mistakes, not a proof, and the
drop-then-recreate exemption covers exact re-creations only (the same
signature, the same table, created after the drop). It also flags `SET SCHEMA`,
`ENABLE ROW LEVEL SECURITY`, `REVOKE`, the drop of an extension, domain,
procedure or rule, and any SQL built at run time (`EXECUTE`, `format(...)`).
The test sees one migration: a contract and the code change it relies on must
also ship in different releases, which only the author can keep apart.

🛑 **A migration that has been merged is never edited again.** Drizzle stores a
hash of each file and decides what to run from the highest `created_at` it has
applied; it never re-reads an entry it has run. Editing an applied migration
does not re-run it, does not warn and does not fail: the database keeps the old
shape while the repository claims the new one. To change what a merged
migration did, write a new migration that corrects it.
`tests/unit/migrations-immutability.test.ts` compares every migration against
`origin/main`.

🛑 **Never hand-write a journal entry.** Drizzle orders by the journal's `when`,
and an entry whose `when` is below the highest already applied is skipped in
silence: the command prints success, exits 0 and creates nothing. `db:new`
sets `when` to the later of now and the last entry plus one. After merging
`origin/main`, if the journal conflicts, run `bun run db:restamp`: it takes
main's journal, appends your migrations after it, re-stamps any that fall at or
below main's tail and renames their files to match.

A test that replays one migration against hand-built old-shape rows can go once
the release carrying that migration has been deployed; a test of the code's
behaviour in the same file stays.

## Tests

Tests live in `tests/{unit,integration,e2e}/`: Vitest for unit and integration
tests, Playwright for end to end.

## What gets a test

**Behaviour that matters**: money and Stripe, membership state and dates,
sign-in and permissions, imports, erasure, sending email, migrations. A copy,
colour, spacing or layout change gets screenshots for the reviewer, not a test:
a test that pins a string or a pixel is a cost every later change pays.

A unit test that reads the source tree rather than importing it should name the
directory it walks as one string (`join(ROOT, "src/services")`), so a tool that
picks tests by changed file can find it.

## 🛑 Reality-check rule: expectations come from the artefact, not from memory

The commonest serious bug is code and test agreeing with each other while both
are wrong about the world: a guard that names a route that does not exist, with
a test asserting the same phantom path; a webhook guard that assumes
millisecond timestamps, tested in milliseconds, while the vendor sends seconds.

1. **Any literal that names something outside the file you are editing** (a
   route path, a form action, an environment variable, a column, a vendor's
   header, field or unit) **is verified against its source when you write it.**
   Grep the route file, read the schema, check the vendor's documentation, and
   put the unit or source in a comment. Never type a path or field name from
   memory.
2. **One side of every assertion derives from the real artefact**: the actual
   file on disk, the actual form `action`, a captured real payload, not a value
   you wrote a moment ago from the same assumption as the code under test.
3. **"Verified" means one real interaction with the real surface**: a
   screenshot of the rendered page for UI, one genuine delivery for a webhook,
   one live call against test resources for a vendor API. Until then, write
   "untested against the real thing" in the commit and the description. This
   applies with extra force to money, consent and authentication.
4. **Verifying a symptom is not verifying a cause.** Reading an exported file
   confirms what the file holds, not why. An explanation needs its own artefact:
   read the schema as well as the output, and be wary of a cause that arrives
   already phrased as a finding, because it is the easiest thing to repeat and
   the hardest to re-derive.

## 🛑 Addresses are international, not UK-with-exceptions

Members and practitioners live outside the UK. **An address is usable if it has
a UK postcode or a town**; either alone is enough. The rule is `isPlaceable()` in
[`src/lib/work-locations.ts`](../src/lib/work-locations.ts): route every address
form and every "do we know where they are" check through it rather than
re-implementing "must have a postcode". A postcode places someone precisely; a
bare town places them through a worldwide geocoder as `"<town>, <country>"`, so
the country field is part of the address, not decoration. Phone numbers,
currency and date formats follow the same principle: a field a non-UK member
cannot fill in is a bug.

🛑 **The country is where the address places them, not what was typed.** Every
home-address geocode records the provider's country (and, for the UK, the
nation) in `placed_country` / `placed_nation`, written in one place
(`services/home-address.ts`). Every screen that asks which country someone is in
reads those first: `effectiveCountry()` in
[`src/lib/placed-country.ts`](../src/lib/placed-country.ts) in code,
`effectiveCountrySql` in SQL. The typed country stands in only when nothing
placed, and is never overwritten. A wrong country is fixed by correcting the
address, never by editing the country. Jersey, Guernsey and the Isle of Man are
their own countries, not UK postcodes. Every geocode also records its attempt
and, on a miss, a reason, so "not on the map" is a fact with a cause.

## 🛑 Proportion: a rare path gets the simplest lawful answer

Decide edge cases by plain common sense, not by what is belt-and-braces and
ticks every box. A path that almost never runs (erasure is the example) should
get the simplest correct answer; a manual step or a line in a document often
beats code. Name a rare corner in the pull request description in one line
instead of building it.

## 🛑 Renames stop at the user-facing surface

When a product surface is renamed, the rename covers what a member or staff
member reads: routes, labels, report titles, copy. It deliberately does not
touch the machine names underneath: stored configuration keys, `/api` prefixes,
service and lib file names, table names, report keys, client-event prefixes and
query keys. Renaming an identifier nobody reads buys nothing and costs
migrations, broken stored state and churn in every spec. Finding an old name in
code next to the new one on screen is the arrangement working. A machine name
that genuinely must change is a decision to raise, not a tidy-up.

## Keyboard-first

Every interactive surface must be operable without a mouse, with consistent
patterns across the public site and the admin; see `keyboard.md`.
Wiring the keyboard behaviour and extending the matching end-to-end spec is part
of "done" for any new interactive feature.

## File upload boxes take a dropped file

Every file upload box takes a file dragged onto it as well as one chosen with
its button. Mark the box `data-file-drop` around its `input[type="file"]` and
wire it from `src/lib/file-drop.ts`: an Astro page calls `enableFileDrops()`
from its script, a React component puts `ref={fileDropRef}` on the box. A drop
only fills the input, exactly as a choice would.

## Faceted filtering

Public lists and admin lists follow one set of rules, sharing logic in
`src/lib/facets.ts`: a left rail of checkbox groups with dynamic counts, a
"More (N)" cap (ticked options always shown), collapsible on a phone, keyboard
and no-JS friendly. See `facets.md`.

## Section-owned settings

A section's settings live inside that section, reached by a secondary cog
button at the top of its left sidebar, opening as a sub-page of the section.
The central settings page holds only what crosses sections.

## UI copy: public site and admin

Copy follows `copy-style.md`: plain, human, specific, and none
of the tells of machine-written prose. It applies to `src/pages`,
`src/components` and `src/admin`.

- 🛑 **No em dashes in prose a member reads.** `tests/unit/em-dash-prose.test.ts`
  and `tests/unit/system-email-templates.test.ts` hold it; `copy-style.md` has
  the replacements. The admin is outside the rule.
- 🛑 **Don't make the reader read.** Text is a failure: if a control needs a
  sentence under it, fix the control. Delete before you tighten, and drop happy
  talk, instructions and reassurance outright.
- 🛑 **A dialog lists files, not themes.** An export or download dialog names the
  artefact once, lists what is in it by filename, gives only the exclusions that
  change what the reader does next, and stops.
- 🛑 **No standfirst paragraph under a heading.** A line earns its place only if
  the reader could not have known it and can act on it.
- **One layout from 375 to 1440 px** that gives things up in order, never a
  desktop design and a phone design.

## Traps

### 🛑 The production CSP kills inline handlers, and the dev server hides it

`astro.config.mjs` sets per-build script hashes and no `script-src-attr`, so any
`on*=` attribute is silently dead on the built site: the control moves, nothing
submits, nothing complains. Write listeners in a hoisted `<script>` (Astro
bundles and hashes those), and verify anything CSP-sensitive against
`bun run build` and `bun run preview`, never `astro dev`.
`tests/e2e/csp.spec.ts` fails any `on*` attribute in the rendered DOM.

An inline script whose body depends on the row is a second form of the same
trap: hashes are computed at build time, so a script carrying per-entity content
has a different hash on every page and is in no allowlist. `define:vars` is the
trap with a name, since it bakes the value into the body.

- Pass the value on the element and read it from the DOM, so the body is the
  same bytes for everyone.
- A per-entity data block (`application/ld+json`, `application/json`) hands its
  hash to `Astro.csp.insertScriptHash()` at render; `src/lib/structured-data.ts`
  serialises and hashes together, so the bytes hashed are the bytes served. It
  escapes `<`, which `JSON.stringify` does not.

### 🛑 A web worker's URL exists only in the built output

A library that builds its worker's URL at runtime
(`new URL('./worker.mjs', import.meta.url)`) gives a bundler nothing to see, so
the file is never emitted and the request 404s. The result is a map that looks
right (size, controls, attribution) with a blank rectangle where the streets
should be, and nothing is logged. Import the worker as a URL
(`...?worker&url`) so Vite emits it. Assert on a readiness signal that follows
the pixels (the map's `load`, and a canvas with a non-zero backing store), not on
the container, and not on `idle`, which a bridged map may never reach.

### A JSX comment inside a ternary branch or an attribute list breaks the build

Put the comment above the element.

### A `client:only` island measures its container once

Anything sized from the container at mount is wrong if the container changes
after. Re-measure on resize, or size with CSS.

### `toHaveText` normalises whitespace for a string but not for a regex

Match a regex against normalised text, or use a string.

### A subquery in a selected column goes in its own `sql`

Interpolating a Drizzle subquery inside a larger `sql` fragment can rewrite its
column references. Build the subquery as its own `sql` value and reference that.

### A seed change needs a throwaway database to prove itself

A seed that is idempotent on a database that already has the rows proves
nothing. Run it against a freshly created database.

### Check the live data before concluding the code is wrong

A symptom reported on a real installation may be the data, not the code. Read
the row before rewriting the query.

### A fixture pinned to an absolute date ages out in silence

Derive dates in fixtures from now, or freeze the clock in the test.

### Shell scripts: `set -eo pipefail` makes two shapes silently wrong

Scripts here run under `set -eo pipefail`.

1. **`cmd | filter` inside `$(...)` kills the script on the assignment when
   `cmd` fails**, so the explanatory error you wrote below it is unreachable
   exactly when it is needed. When the assignment only gathers information, add
   `|| true`:

   ```bash
   newest=$(ls -t "$DIR"/dump-* 2>/dev/null | head -1 || true)   # then test $newest
   ```

2. **`producer | grep -q` inverts**: it goes false exactly when the thing is
   present. `grep -q` exits on the first match, the producer dies of SIGPIPE
   (status 141) and `pipefail` makes that the pipeline's status. Whether it
   fires is a race against the pipe buffer, not a size threshold. Capture, then
   match in the shell:

   ```bash
   listing=$(some-command 2>/dev/null || true)
   case $'\n'"$listing"$'\n' in
     *$'\n'"$name"$'\n'*) found=1 ;;
   esac
   ```

Test these by reintroducing the bug, not by reading the diff: a test that has
never failed has not been shown to test anything.

## Pre-commit hooks

Install them with `./setup-hooks.sh`. The hook runs an environment-variable
coverage check, a YAML syntax check, a documentation link check and a secret
scan, and all four block. Do not use `--no-verify` to get past one.

## Secrets

Never commit unencrypted secrets. Local development values go in `.env`
(gitignored); a deployment's values live in its own environment file, outside
the repository.

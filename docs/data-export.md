# Taking the membership out of Harbour

Settings → Export data → "Export the membership records". Superadmin only,
typed confirmation (`download`), an `export.database` line in Activity, and the
confidential sections behind a second, default-off tick.

| | |
|---|---|
| Each person's record (the same builder as the per-person export) | [`services/member-export.ts`](../src/services/member-export.ts), `memberRecord` |
| The archive, the README inside it, the audit line | [`services/portable-export.ts`](../src/services/portable-export.ts) |
| Which record section carries each table that points at a person | [`services/member-links.ts`](../src/services/member-links.ts) |
| The ZIP writer (no dependency) | [`lib/zip.ts`](../src/lib/zip.ts) |
| Route | [`api/exports/database.ts`](../src/pages/api/exports/database.ts) |
| UI | [`admin/ExportDatabaseDialog.tsx`](../src/admin/ExportDatabaseDialog.tsx) |

All three export dialogs end on one link to the deployment's own guide to what is in each zip
([`admin/ExportDocsLink.tsx`](../src/admin/ExportDocsLink.tsx)).
The journal is a separate export.

## What this is for

Harbour is a custom build with one developer. The risk a society carries is that
nobody left can operate it, and the membership is stranded inside a Postgres
schema. The nightly `pg_dump` needs an SSH key, the
box and the backup key. This is the answer a trustee with the admin password can
reach: one button, one file another organisation can act on.

## What comes out

`harbour-export-2026-09-30.zip`, a few MB:

```
README.md                       written for a stranger: what is here, what is not, what to do first
members.csv                     one row per person, for an importer or a spreadsheet
data/memberships.csv            membership history, one row per run
people.json                     one entry per person, one per line: their whole record
society.json                    what belongs to no one person
reference/counts.csv            rows in each CSV, entries in each JSON section
reference/data-dictionary.csv   what every CSV column means
```

**`people.json`** holds, for every person, exactly what the per-person export
(the record's Export button, and the subject access request) gives them: the
person row, memberships, membership history, payments, Gift Aid, events booked,
organised and spoken at, CPD certificates, office notes, emails sent and campaign
deliveries, consent, practice addresses, affiliations, committee service, UKCP
renewals, journal work, directory figures and enquiries, conference proposals.
One builder makes both, so they cannot disagree about what a person's record
holds, and a table that points at a person is decided once, in
`member-links.ts`, for this export, the merge and the erase
(`tests/unit/member-links.test.ts` fails on one nobody has decided about).
The per-person export carries the UKCP renewals and the supervision
confirmations a person gave only for a role with The UKCP file (a superadmin);
for anyone else it leaves them out and says so in `notIncluded`. A subject
access request is answered with a superadmin's export, which holds the whole
record.

**`society.json`**: the membership tiers and prices, the events, the places and
payments and Gift Aid declarations with no person on them (an erased person's,
kept for HMRC), the Gift Aid claims filed with HMRC, the do-not-email list,
fingerprints of erased people (so a re-import cannot resurrect them), the
retention settings and the membership history cut-off, and every attached file
by name and owner.

**Confidential sections.** Unticked, each record leaves out `officeNotes`,
`accreditationRenewals` (fitness-to-practise declarations, insurance, client
hours, CPD, supervision) and `supervisionConfirmationsGiven`, and the README says
so **in counts** ("12 office notes, 30 UKCP renewals and 4 supervision confirmations covering 22 people"), so
an export taken without them cannot be mistaken for a complete one years later.

**`members.csv` and `data/memberships.csv`** are flat views of the same
records, for a membership system's importer and for the office's spreadsheet.
Each column is its header, its meaning and its cell in one place
(`MEMBERS_CSV`, `MEMBERSHIPS_CSV`), which also writes the data dictionary.
The columns are the ones the earlier export had, in the same order, because
membermojo binds by position: a new column goes on the end (`Address line 2`
did). The formats follow the importers researched: dates `YYYY-MM-DD`, `Yes`/`No`,
several values joined by `|`, the country as a name and an ISO code.

JSON for the whole record: a person's record is nested lists that one CSV row
cannot hold, and one builder is what lets the per-person export and this one
stay the same. The spreadsheet layers it replaced are gone.

## What does not come across

1. **Stripe subscriptions.** Recurring billing lives in Stripe. Moving platform
   means every member re-authorises; the customer and subscription ids are here
   to reconcile and cancel.
2. **Passwords and two-factor secrets.** Live credentials never leave.
3. **Attached files.** Never in the zip: they are the easy half of a recovery
   (the uploads backup holds them, and a tar needs no schema knowledge), and one
   click producing every insurance certificate in the Society would be the
   platform's largest exfiltration surface. `society.json` lists them so the set
   can be checked against the backup.
4. **The journal**, which has its own export.
5. **A way back in.** There is no importer; rebuilding Harbour from this is a
   developer job.

## Where it lives, and who can press it

A plain section on Settings, not a danger zone: it destroys nothing, and it is
the one whole-platform action in the admin. Superadmin only
(`assertSuperadmin`), where every other export takes `people:write`: this one is
strictly larger. Rate limited (six an hour), `cache-control: no-store`.

## Not yet proven

It has never been fed to another platform. The independent audit's CiviCRM task
(`independent-audit.md`, A5) imports `members.csv` and `data/memberships.csv`;
`people.json` needs a developer or a data tool.

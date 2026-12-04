# The person model — one entity, roles derived

Status: **BUILT 2026-07-05** (all four slices; migrations 0093 + the slice-1/2 service changes). Supersedes the "non-member attendees" backlog note and the ad-hoc contacts/members split.

## Principle

Harbour tracks **people**, full stop. "Member", "contact", "event attendee", "staff" are **not types of record** — they're things that are **true about a person** because of the relationships they hold:

| A person is a… | …because they have | Modelled by (today) |
|---|---|---|
| **Member** | a *live* membership | a `memberships` row that satisfies `liveMembership()` |
| **Former member** | an *ended* membership | a `memberships` row that no longer does |
| **Event attendee** | an event booking | an `event_tickets` row |
| **Speaker** | spoke at an event | an `event_people` speaker row, or an accepted `event_proposals` row |
| **Donor** | gave money | a settled `donation` in `contributions` (a Gift Aid declaration names a donor the payment does not) |
| **On the committee** | an active post | a `committee_appointments` row on an active `committee_positions` post |
| **Newsletter subscriber** | consent, now | `marketing_opt_in` on and no Newsletter opt-out in `member_email_prefs` |
| **Attended** (a kind of event, within a period) | a place they attended | an `event_tickets` row that `ticketAttended` counts, on an event whose category is `conference`, `workshop` or `cpd`, or any event |
| **UKCP registered** / **Renewal outstanding** | the record's switch; this cycle's renewal not in | `members.ukcp_registered`; no submitted or approved `accreditation_submissions` row for the cycle just finished |
| **Staff** (admin / committee) | a granted role | a `member_roles` row |

🛑 **"People records people, of all different kinds"**.
Every non-deleted person is in People. What kind of person they are is derived
from their real records, never a label somebody typed: the hand-set person tags
(a fixed list of ten, "Conference speaker" with no conference, "Newsletter
subscriber" left on after an unsubscribe) were retired that day, and their
table dropped on 28 September; the ad hoc ones (press, partner, supplier,
volunteer, other, prospective member) were let go, not kept as notes. The rows
from Speaker down are People's Spoke at, Donated, On the committee, Newsletter
subscriber, Attended and UKCP status facets (`services/people-facets.ts`, shared through
`lib/people-filter.ts`, so a saved view and a campaign audience read the same
answer). Anything genuinely ad hoc about a person is a staff note.
**Don't reintroduce a free label list.**

One person can be several at once (a member who also spoke at a conference; an attendee who later joins). So **none of these is a column that says "what kind of person this is"** — adding a `members.kind` / `person_type` enum would be an anti-pattern that fights the model. Status is **derived** from the relationships, exactly as "member" already is (membership status lives in `memberships`, never as a flag on the person).

### 🛑 "Live" is not `status = 'active'`

`status` is the state of the **mandate**, not of the membership. Turning off
auto-renewal makes Stripe write `cancelled` on the day of the click, with
`cancel_at` set to the end of the period the member has **already paid for** —
so somebody who cancels in month two of twelve reads `cancelled` while being a
member for ten more months. **They remain a member until that date**: journal, archive, recordings, members' ticket rate, directory
listing, and the Society's own headline member count.

    active OR (cancelled AND coalesce(cancel_at, current_period_end) > now)

One definition, in `src/services/membership-check.ts`. `hasCurrentMembership` /
`currentMemberIds` / `isCurrentMember` for one person or a list; `liveMembership(now)`
is the SQL fragment, for a gate that needs the rule inside a bigger query (the
public directory, the member count). `lapsed` never consults the dates, and
`cancelled` with no dates at all is over — nothing is given away on a missing
column. Archived and erased are excluded on top, whatever the membership says.

`tests/unit/membership-check-chokepoint.test.ts` fails the build if a screen
writes its own copy.

## Where we already are (good news)

The codebase already leans this way — the convergence is finishing a direction, not a U-turn:

- **`members` is the person table.** It holds active members, former members, and pending joins; "member" is derived (`lib/member-status.ts` maps `memberships.status`). One canonical row per email (unique index) is the whole-app identity key.
- **The admin People list already unions two sources** (`src/admin/PeopleList.tsx`): `members` (keyed `m:<id>`) + `contacts` (keyed `c:<id>`), one facet/search UI over both, with a unified **Category** facet ("Member" vs each contact kind). Its own comment says this is "a UI union, not a schema merge (that lands with *promote contact to member*)" — i.e. the merge is anticipated.
- **Every member-only surface already gates correctly** on membership/`directoryOptIn`, so a person with **no** membership never leaks into the public directory, member pricing, or journal paywall. An event-attendee person is safe by construction.
- **Contacts are self-contained** — `contacts` + `contact_communications`, no outbound FKs — so they're cheap to fold in.

## The two real gaps

1. **A person with no membership is invisible + mislabelled.** The admin People *members* fetch `INNER JOIN`s `memberships`, so a person with no membership row (an event attendee) doesn't appear. And `deriveStatus(null)` returns **"Former member"**, which is wrong for someone who was never a member.
2. **Audiences are hard-gated to members-only.** the audience filter returned `null` for any non-"member" category, and `audienceForFilter` only ever queries members. So an event attendee (or contact) who opts into the newsletter **cannot be targeted** — the opposite of "trackable warm audience". This is the crux of what to fix.

## Target model

- **`members` is renamed-in-concept to "people"** (an actual table rename is optional/cosmetic — deferred). A person row may carry only the basics (name + email — attendee/contact level), or the full directory/accreditation profile (member level); roles sit on top.
- **A contact is a person, not a separate record.** `contacts` and its `kind` folded into people (slice 3), first as hand-set tags, since retired (slice 5): what kind of person somebody is comes from their records. `contact_communications` folds into `member_communications`.
- **Person status is derived** from relationships, extended to name the non-member case honestly:
  - *Active member* — active membership
  - *Former member* — ended membership
  - *Pending* — pending membership
  - *Non-member* — no membership row at all (attendee / contact / prospect); the sub-flavour (attendee vs speaker vs …) comes from their records (tickets, speaker links, donations), not a status.
- **Audiences resolve over people with consent**, not "members only". Inclusion is gated by `marketingOptIn` + one-click-unsubscribe + the per-category subscription (`member_email_prefs`) + suppression — *exactly as now*, just no longer pre-filtered to active members. So an attendee who ticks "newsletter" is targetable and trackable; one who doesn't, isn't.

Nothing about member-only surfaces changes — they keep their membership/`directoryOptIn` gates, so non-members still can't reach member content.

## Convergence plan — build order (resequenced 2026-07-05)

Approved to build all of it; sequenced so each slice ships green with no throwaway
work (the doc's original 1→2→3 would have built a category shim in Phase 1 and
reworked it in Phase 3 — the category/status/audience/contacts pieces all touch the
same "derive a person's category from relationships" core).

### Slice 1 — Attendees become people ✅ DONE (commit 1de1f34)
- **On booking** (`services/events.ts` `bookEvent`, non-member path): **find-or-create a person by email** (dedupe on the unique email index → one identity across events; a booking under a known email links to that existing person), set `event_tickets.memberId` to it. The person has **no** membership and `marketingOptIn=false` (a booking isn't consent).
- **Reach is automatic**: the attend reminder + message-attendees already target ticket-holders by `memberId`; once the ticket links a person, non-member bookers receive them — the v1 gap closes with no email-audience change. They also show on the event's own attendee list.

### Slice 2 — Person foundation + admin visibility ✅ DONE
- **Status derivation** (`lib/member-status.ts`): `derivePersonStatus({membershipStatus, hasTicket})` → membership status if any, else **"Event attendee"** (holds a ticket) or **"Non-member"**. `MEMBERSHIP_STATUSES` / `isMembershipStatus` name the "is/was a member" set. `deriveStatus` unchanged (membership rows).
- **Admin visibility**: `listMembers` moves `INNER JOIN memberships` → `LEFT JOIN`, keeping membership-holders **plus** ticket-holders (an `EXISTS` on `event_tickets`) — bare no-membership-no-ticket rows stay hidden. `MemberRecord.tier` / `Member.tier` are now nullable; PeopleList's Category facet gains **Event attendee** / **Non-member** (a members-table person is "Member" only with a membership status), and the sort/render/CSV null-guard the tier.
- *Follow-up (slice 3 polish):* ✅ done 2026-09-27. The record's status tag says what the People row says (`getMemberForAdmin` resolves `displayStatus` with `derivePersonStatus`), and a role that reads member-or-not only sees "Non-member", never "Former member".

### Slice 3 — Fold `contacts` into people ✅ DONE (tags since retired, below)
- **`person_tags`** table (migration 0093): multi-valued CRM tags on the person (prospect / speaker / press / partner / supplier / funder / volunteer / other). The migration moves any existing contacts → people + tags (dedup by email) and their comms → `member_communications`, then drops `contacts` + `contact_communications` (prod was empty; local/seed had 11).
- **Retired** `services/contacts.ts`, `/api/contacts*`, `ContactDetail`, the `contacts` schema. `listMembers` now surfaces tagged people too and returns each person's `tags`; the People list is **single-source** over people, its Category facet deriving member/attendee/non-member + each tag. `NewPerson`'s "contact" mode creates a tagged person via `/api/members`; global search drops its contacts group; `seed.ts` seeds tagged people. Tags are viewed/edited on the person record (`MemberDetail`), and set at create; `PUT /api/members/:id/tags`.
- *"Promote contact to member"* is now just adding a membership to the person.

### Slice 4 — People-wide audiences ✅ DONE (the newsletter-for-attendees unlock)
- `filterMemberIds` (`services/campaigns-audience.ts`) resolves a saved-view filter over **people**, not only members: the Category dimension mirrors the People list exactly — `member` = holds/held a membership, `event_attendee` / `non_member` = the derived no-membership statuses, anything else a person **tag** — and the status dimension gains the two derived statuses. The members-only pre-filter ("contact-only view → null audience") is gone.
- **Consent does all the gating, the audience shape does none**: `marketingOptIn` + suppression + the per-category subscription apply to every person. So an attendee who opts in to the newsletter is targetable; the booking default (`marketingOptIn=false`) means nobody is emailed just for booking. The seeded "Other contacts" view (its filter is the old kind list = today's tags) resolves again.
- Reminder defaults ("Active members") and the footgun guards unchanged — this *enables* deliberate non-member audiences, it doesn't blast them. Integration-tested (`people-audiences.integration.test.ts`).

### Slice 5 — Tags retired, everyone listed ✅ DONE 2026-09-26, table dropped 2026-09-28
- **Every non-deleted person shows in People** (`queryPeople`). The old rule — a membership, a booking or a tag — made the tag the hidden thing deciding who existed, and so who any campaign could reach. Consent is unchanged and still does all the gating; the guest article buyer (`findOrCreateMemberByEmail`) now starts NOT consenting, as a guest booker always did, because the column default would otherwise have become a send.
- **Nothing reads or writes `person_tags`**: not the record, the People rail, Add person (now "Member of the Society" / "Not a member"), audiences, or either export (`tags.csv` is gone). Migration `20260927T212407_retire_person_tags.sql` removes the system "Other contacts" view and files never-member website subscribers as contacts.
- **Release 2** (`20260928T114457_drop_person_tags.sql`) drops the `person_tags` table and the dead `contact_kind` enum it was filled from. The ad hoc tags went with it.

### Optional / later
- **Optional login for attendees** — already supported (`auth_credentials` is optional per person); offer a "set a password" so they carry one login across events. Slots in any time after Phase 1.
- **Table rename `members`→`people`** — purely cosmetic clarity; large mechanical diff; skip unless we want it.

## Risks & notes
- **Auto-creating a person per non-member booking** is the point (warm audience, one identity), and lawful (contract / legitimate interest) — but it does mint rows from possibly-throwaway emails. Dedupe-by-email keeps it clean; GDPR erasure already soft-deletes people.
- **`deriveStatus(null)`** → "Non-member": every no-membership person is listed now, so any code treating "no membership" as "Former member" is visible, not hidden.
- **No new type column** — if a future change is tempted to add `person.kind`, that's the anti-pattern this doc exists to prevent.

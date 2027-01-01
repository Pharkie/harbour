# Extensions (add-ons) — the framework, Mailchimp and Zoom

Some integrations aren't core Harbour: they connect
an outside service, not every society will want them, and they should be switchable
without a deploy. So they're built as **extensions** — a small framework, plus
Mailchimp as the first real one.

## Why a framework and not just "a Mailchimp integration"

Three things recur for any outside service, and writing them once is cheaper than
writing them three times: **an on/off switch**, **credentials + settings that live
somewhere sane**, and **an honest status** ("configured but off", "on but the key is
missing"). Zoom, SES and Stripe each hand-rolled the dormant-until-keys pattern; the
framework is that pattern made explicit and visible to the office.

The bar for adding one: it must be **switchable off without breaking Harbour**. Core
behaviour never depends on an extension being on.

## Framework design

### The catalogue (pure)

`src/lib/extensions.ts` — a client-safe list, so the admin UI and the services read
the same definitions:

```
{ key, name, summary, what it does, envVars[], settingsSchema, docsUrl }
```

Adding an extension is a registry entry plus its service; the admin page needs no
changes.

### Where config lives

- **Credentials → the admin, encrypted; or the box env.** Set them in Settings →
  Add-ons and they are stored in `extension_settings.secrets`, encrypted with
  AES-256-GCM (`services/secret-box.ts`, the same box that has held TOTP secrets
  since June — the key lives in the box env and never in the database, so a dump of
  the table on its own yields nothing). An env var of the same name still works and
  is how a fresh install bootstraps.

  **The admin wins where both exist.** That is what makes rotating a key in the UI
  take effect without a deploy; env-first would silently ignore a newly pasted key
  while a stale one sat in the environment.

  Credentials are not env-only: an add-on the office can see, and read the name of
  the missing variable for, must be one it can add without a hosting change.

  The one thing the office still cannot do from here is set the *encryption key*.
  With none on the box the save path REFUSES rather than writing an API key in
  plaintext, and the page says so. `EXTENSION_SECRETS_KEY` if you want a dedicated
  one; otherwise it falls back to `TWO_FACTOR_KEY`, which a deployment with staff
  two-factor already has, so the add-on page works with no hosting change.

- **Enabled flag + non-secret settings → DB** (`extension_settings`): which audience,
  sync cadence. These are office decisions, changed from the
  admin, and safe to back up. 🛑 **Nothing that authenticates goes in
  `settings`**, which sits in clear in every dump: a shared secret such as the
  Mailchimp webhook's `?key=` is a credential, in `secrets` with the API key.

- **A credential can be optional** (`optional: true` in the catalogue): the
  add-on runs without it, so it is not counted in `configured`, and whatever needs
  it refuses everything until it is set. The Mailchimp webhook secret and Zoom's
  Secret Token are two.

- **Every credential change is AUDITED** — `extension.credentials_changed`, with
  the names of the credentials set and cleared and **never their values**. The
  trail is exportable, so a credential quoted in it would be precisely the leak
  the encryption prevents. Turning an add-on on or off is audited too
  (`extension.turned_on` / `extension.turned_off`): that is the moment member data
  starts going to an outside company, and "who did that, and when" is the first
  question afterwards. A save that changes nothing writes no entry.

An extension is **live** only when it's enabled AND its credentials are present.
Those are two different failures and the UI says which: *"On, but API key isn't
set"* is a much better message than silence.

**The missing credential is named for whoever can act on it**, in one of two
vocabularies (`missingCredentialNames` in `lib/extensions.ts`): the field's own
label — *"API key"* — when the office can set it here, and the ENV VAR NAME —
*"MAILCHIMP_API_KEY isn't set on the server"* — when it can only be set on the
box. Printing an env var at a superadmin sitting in front of the very field that
would fix it sends them to find a developer, which is the errand this store exists
to remove; printing a friendly label at somebody who has to edit `deploy/.env`
tells them nothing they can use.

### Present and correct are different things

**Turning an add-on on asks the outside service whether the credentials actually
work**, where the extension offers a check — `HOOKS` in `services/extensions.ts`,
which is also where an extension says how to throw away anything cached from
credentials that just changed. Zoom's check mints a Server-to-Server token, the
cheapest call that proves all three values at once.

Without it, a typo in a client secret is discovered weeks later, when publishing
an event quietly creates no meeting — a failure a long way from its cause, in
front of somebody who cannot fix it.

🛑 **Only an outright rejection stops the switch.** Zoom answers bad credentials
with `400 {"reason":"Invalid client_id or client_secret"}` (verified against the
live endpoint), and that reason is shown as-is: it knows which of the
three is wrong and we don't. A timeout, a 429 or a 5xx says nothing about the
credentials, and must never be able to hold an add-on off for someone else's
outage — hence `rejected` on `ExtensionCredentialCheck`. The call is bounded at
8 seconds, because a person is waiting on the button.

🛑 **Read credentials through `extensionSecrets(key)` / `extensionSecret(key, name)`,
never `env()` directly.** A module-load `env()` read — which is what both clients
used to do — makes anything set in the admin invisible and turns the add-on page
into a display that lies. Those resolvers are async, and `if (!somePromise)` is
always false, so `tests/unit/async-config-guards.test.ts` fails the build if a call
site loses its `await`; three of them did, for a few minutes, and TypeScript said
nothing.

### Conventions an extension follows

- **Service** `services/<key>.ts` — gated on `isConfigured()`, never throws at
  callers, no-ops when off. Same contract as `services/zoom.ts`.
- **Webhook** (optional) at `/api/ext/<key>/webhook`, authenticated by the service's
  own scheme (HMAC where the vendor signs; a URL secret where they don't — see the
  Mailchimp note below). The convention is on the signed-out list in
  `src/lib/public-api.ts` (GET and POST), so a new extension's webhook needs no entry.
- **Jobs** (optional) — a pg-boss queue for periodic sync, registered in `jobs.ts`
  and self-gating on enabled+configured, so turning the extension off stops the work
  without unscheduling anything.
- **Status** — every extension reports `{ enabled, configured, lastSyncAt, lastError }`
  for the admin page. Failures surface here rather than only in logs.

---

# Mailchimp extension

## 🛑 HARD RULE — no writes to a live audience outside production

Nothing may write to a society's live Mailchimp audience from anywhere but its
production deployment. The audience is a working list: contacts, tags and unsubscribe history that
the office depends on.

- **Reads are fine** — the preview (`mailchimp-preview.ts`) and the opt-out
  reconciliation both only READ Mailchimp. The reconciliation writes to *Harbour*,
  never to Mailchimp.
- **Writes are not** — `syncMailchimpAudience`, `syncMailchimpMember`, the bounded
  test sync. Point those at a throwaway audience.
- **The code holds the line by environment.** Every write path refuses the live
  audience unless `HARBOUR_ENV=production`; anywhere else (a staging site, a
  restore rehearsal, a laptop) a run needs an
  explicit `confirmedLiveWrite`. In production a run that would create more than
  100 contacts still needs `confirmedBulkAdd` (`services/mailchimp-sync.ts`).
- **The nightly job cannot fire it by accident** outside production: the sync
  no-ops unless the add-on is BOTH enabled and configured, so leave it off there.

Ask before any run that writes to the live audience from anywhere else. "It's only
a couple of contacts" is still a write.

## The shape

Mailchimp is **not** taking over newsletters, and Harbour is not feeding it drafts.
The two are **parallel senders**, each composed in its own tool:

| | Composed in | Sends |
|---|---|---|
| **Harbour (SES)** | Harbour's composer | all transactional mail, and campaigns |
| **Mailchimp** | Mailchimp, using its own templates + variables | campaigns, when the office prefers it |

Both are maintained. Harbour's only contribution to a Mailchimp send is the
**audience** — the contacts and tags to pick from. See the won't-do below.

## Harbour is the source of truth

People and consent live in Harbour; **Mailchimp is a projection of it**. Existing
Mailchimp audiences are ignored — Harbour builds its own audience from its
database, so there's no legacy list state to reconcile.

## The risk this exists to solve

Two systems each holding their own unsubscribe state. Someone unsubscribes in a
Mailchimp newsletter; Harbour never hears; Harbour later emails them under its own
consent record. That's a data-protection failure, and it's exactly what the current
manual CSV export quietly causes every time it re-adds someone who opted out.

**So the inbound half is not optional.** A Mailchimp unsubscribe/complaint writes
straight back into Harbour's own consent model. One unsubscribe, wherever it
happens, is honoured everywhere.

### How an unsubscribe is SCOPED

Harbour has granular categories (newsletter / announcements / ad-hoc /
event-reminders) under the `marketing_opt_in` master switch, and the scoping matters:

- **unsubscribed → opt out of the `newsletter` CATEGORY**, not the master switch.
  They left the newsletter the office sends from Mailchimp; that is not a statement that
  they no longer want to hear about events or their own membership. Flipping the
  master switch would discard consent they never withdrew.
- **cleaned → `email_suppressions`.** A hard bounce isn't a choice, it's a fact
  about the address, so it belongs in suppression (which blocks everything) rather
  than in anyone's preferences.

_Revisit if the office ever sends announcements or event mail via Mailchimp too:
then a list-level unsubscribe would legitimately mean more than newsletters._

### The historical gap — a one-time reconciliation

The webhook only prevents FUTURE drift. A society switching the add-on on may
hold people as consenting who already unsubscribed or hard-bounced in Mailchimp,
and Harbour would email them. Before the first SES send, import them with the
same scoping as the webhook (a dry run by default; `--commit` applies), and
only then read the preview: its archive figure counts what Harbour records, so
before the import it leaves out everyone whose unsubscribe is still to come in.

### A new yes after a Mailchimp unsubscribe

The nightly pull keeps a Newsletter yes that the person gave after unsubscribing:
the newsletter box on a join that has since been paid or confirmed (dated when it
was ticked), a box they turned on, or the confirmed public form. It compares the
date of that act with the contact's last change in Mailchimp, which is never
earlier than the unsubscribe. The no wins when the yes has no date of its own
(the WordPress import), the contact has no date or changed after the yes, the
yes was given before the record's address last changed, or a merge carried it
from the other record, whose address differed.

Harbour writes nothing to a contact that is unsubscribed, or whose status it
cannot read, so Mailchimp campaigns do not reach them and Harbour's own
newsletters do. The one write that could resubscribe such a person is bringing
back an archived contact (below), which sends `status: "subscribed"`: whether
Mailchimp then resubscribes one who had unsubscribed before being archived has
not been tried on the demo audience. Otherwise only they can resubscribe, through
a Mailchimp signup form.

## ⚠️ The trap: `status_if_new`

Mailchimp's member upsert takes a `status`. Sending `status: "subscribed"` on every
sync **silently re-subscribes anyone who opted out in Mailchimp** — a genuine
data-protection incident, and an easy bug to ship because it looks correct and the
sync "works".

Use **`status_if_new`**, which applies only when the contact is created and never
touches an existing one. Harbour's own opt-outs are handled by *removing* people
from the sync set (and archiving them), not by pushing a status.

An archived contact is not brought back by `status_if_new`: the PUT answers 200
with status `archived`, and the default member listing leaves archived contacts
out. So only an answer of `subscribed` counts as on the list; the nightly job's
summary line counts the rest of the consenting as "left archived".
`mayReviveArchivedContact` (`services/mailchimp-sync.ts`) brings one back only
for somebody who may be sent the newsletter now, and either:

- Harbour archived that address itself while it was subscribed, and staff have
  not opted them in since; or
- their own yes (`members.newsletter_opt_in_at`: they turned the newsletter on,
  or confirmed the public form) is later than the contact's `last_changed` and
  than Harbour's own last archive of it, and the address is proved theirs or was
  on their record when they said it. A form saved with its boxes as drawn is no
  yes. The box on a signed-out join counts only once the address is proved theirs
  (the emailed link): a payment proves a card, not the address. A yes a merge
  carried from the other record never counts.

Never while a spam complaint stands; after one, only the second way. Otherwise, and where Mailchimp refuses to take the
contact back, it stays archived and the office gets one note on the person's
record; the refusal is dated, and only a later yes tries again. An archived contact is never written to.

## One audience, saved views as tags

The office picks an audience in Mailchimp's own UI by tag. Settled — don't
revisit without a new reason.

**One Mailchimp audience with tags**, NOT several audiences —
Mailchimp bills per contact *per audience*, so someone in three audiences is billed
three times, and their unsubscribe state doesn't carry across. One audience + tags
gives the same "multiple audiences" experience in the picker, at one contact's cost,
with one consent record.

Each shared or system saved People view that may be mailed becomes a tag of the
same name, kept in step by the sync (they were segments until those were removed).

## Who to sync

Mailchimp bills per contact, with a ceiling per plan. A full sync sends everyone
consenting. If the ceiling ever bites, the lever is to sync **active members
only** rather than everyone consenting: lapsed, former and non-member contacts
accumulate over the years, and the audience is arguably more honest without
them. It would be a setting on the extension (sync *all consenting* or *active
members only*); it is not built, since narrowing silently would surprise the
office.

## Outbound sync

- Who: the newsletter audience (marketing consent on, the Newsletter category on,
  not suppressed) — the same code the Harbour composer uses (`consentingPeople`,
  `services/campaigns-audience.ts`), so the two senders can't drift apart on
  who's reachable.
- Upsert by `MD5(lowercase(email))`, so it's idempotent and safe to re-run.
- Merge fields: first/last name, plus tier / status / country for segmenting.
- Tags: one per shared or system saved view the person is in (`mailableSharedViews`).
- Bulk via Mailchimp's batch endpoint; nightly, plus on consent change.
- Somebody who has **said no** is **archived** in Mailchimp (not deleted —
  deletion is permanent and loses their unsubscribe history). No means: a recorded
  unsubscribe, the Newsletter switch off, an archived record, an address on the
  failed list, or a join form with the box left empty once that join is paid for or
  its address confirmed.
- Somebody **never asked** (staff-added, a speaker, an event booker, an imported
  person the old site held no answer for) is left as Mailchimp has them. A
  Mailchimp signup is not copied into Harbour as consent.
- A signed-out join writes its marketing box to nobody until the payment or the
  emailed link proves it, and never over an answer given any other way. A tick
  an earlier version stored at the join (`join:unproven`) is not a yes and not a
  no until that proof arrives.
- A merge gives the kept record the other's newsletter yes, with its date and
  source, when the kept record has no answer of its own. A no on either wins,
  and an unproved tick never carries.
- A run that would archive more than 50 contacts archives nobody, emails staff,
  and does so every night until a superadmin confirms it: Settings, then
  Add-ons, lists the contacts under Mailchimp with an Archive button. The yes
  covers the contacts shown, in that audience, and no others. If more are due by
  the time the sync runs, the ones shown are archived and the rest are listed
  for a new yes (50 or fewer of them go with the next night's run, as any
  night's do). Anyone shown who could not be archived keeps the yes. Turning the
  add-on off or changing the audience drops the list, and erasing somebody takes
  their address out of it. If Mailchimp's contact list cannot be read, no list
  is shown or stored. An agent can read the count (`email_settings`) and cannot
  confirm. A run by hand with `confirmedBulkArchive: true` archives whatever is
  due, whatever the count.
  Opt-outs the nightly import brings in are archived by that same run, so they
  count, and so are the monthly auto-archive's; somebody's own opt-out, or staff
  archiving one person, goes through at once and does not.

A confirmed change of sign-in email, an edit by staff and a merge also archive
the old address, but only on evidence that the contact was this person's: a link
emailed to it was used (not one staff copied), or Harbour itself put it on the
list for them. It waits until the person's current address is on the list,
unless their record says no. Harbour leaves it alone without that evidence and
notes it while it is still subscribed.

Somebody never asked about the newsletter, whose old address is subscribed, has
the subscription moved, recording no consent. It moves only once a link emailed
to the new address has been used (a member's own change is confirmed that way
already), and from an address proved theirs or the one they had before the office
first changed it. Until then the old address keeps the newsletter and the record
says so; only the latest new address counts. The nightly run then moves it (never
while a change is being saved): it adds the new address, or brings back one
Harbour archived itself, and archives the old one. It adds nothing at an address
that is unsubscribed, cleaned, on the do-not-email list or archived by anybody
else, nor past the plan limit, where the move waits and the pause is reported,
nor where Mailchimp has permanently refused it. Moves count under both the
50-contact and the 100 new-contact stops. If their record says no while they
wait, nothing moves and the old address is archived.

The nightly run archives former addresses under the same 50-contact stop as other
archives, and a note goes on the record if one is still failing after a week.
Erasure deletes a former address
for good only with that evidence and while Mailchimp shows it archived. Any other
the audience holds is listed for the office: to delete by hand if it is known to
be theirs and was never archived, and otherwise to check first.

## 🛑 The webhook NEVER changes a sign-in email

`upemail` (a member changing their address inside Mailchimp) is **recorded as a note
for staff, not applied.**

Two reasons, and the second is the serious one:

1. **Architecture.** Mailchimp is a projection of Harbour. Letting the projection
   rewrite the source of truth inverts that — on the one field where it matters most.
2. **Security.** `members.email` IS the sign-in identity, and this endpoint is
   authenticated only by a secret in the URL. Mailchimp cannot send custom headers,
   so a URL secret is the only mechanism available; but that secret sits in
   Mailchimp's stored webhook config and would land in any proxy access log. Anyone
   holding the URL could have repointed a member's login at an address they control
   and then used "forgot password" to take the account. Following an address change
   is a small convenience; that is not a small risk.

What happens instead: a note on the member's record naming the new address, telling
staff the email is only ever changed in Harbour, and warning that until they do it
the next sync pushes the old address back to Mailchimp and may leave the person with
two contacts. A clash with an existing Harbour record gets a different note — very
likely a duplicate to merge — where before it was silently ignored and nobody
learned about it. Notes are de-duplicated, since Mailchimp retries.

Caddy's access log (`deploy/harbour.caddy`) writes `?key=` as `REDACTED`, with
every other link secret Harbour puts in a URL. A change to that filter that lets
the key through means rotating the secret.

With the identity write gone, the worst a leaked webhook URL can now do is forge
unsubscribe or bounce events — a consent-integrity nuisance that the nightly
reconciliation would correct against Mailchimp's own state, not an account takeover.

## Inbound webhook

`POST /api/ext/mailchimp/webhook` handles `unsubscribe`, `cleaned`, `profile`,
`upemail`. Note Mailchimp does **not** sign webhooks, so the endpoint is
authenticated by a **secret in the URL** (the same approach as the SES/SNS endpoint's
outer guard) and treats the payload as untrusted otherwise.

The secret is the add-on's `MAILCHIMP_WEBHOOK_SECRET` credential: saved in
Settings → Add-ons, encrypted, never shown again, with an env var of that name as
the fallback.

## Composing: strictly separate — WON'T-DO "send with Mailchimp"

Harbour does NOT create campaigns in Mailchimp.
An earlier draft of this design had the Harbour composer produce a Mailchimp draft;
that's dropped, and rightly — Harbour-rendered HTML would fight Mailchimp's own
templates, merge tags and design tools, so the office would end up with
something worse than it builds natively.

The split is clean:

- **Harbour composer** → Harbour's own sends only.
- **Mailchimp** → composed entirely in Mailchimp, with its templates and variables.
  Harbour's only job is to put the **audience** there, so the right people and tags
  are available to pick.

Nothing crosses that line.

## Campaign history starts at a chosen date

**Only campaign sends from the chosen date onwards are recorded against members.** A society's
Mailchimp account usually holds ~50 sent campaigns going back years; none of them are
back-filled.

The reasoning is that a back-filled timeline would look authoritative while only
covering whatever Mailchimp happens to have retained, for a period when Harbour
wasn't the system of record. "What have we sent this person" is a question
worth answering exactly, or not answering for that period — a half-populated history
is the one answer that misleads.

Enforced by a **start date** (`campaignsFrom`, set in Settings → Add-ons →
Mailchimp), not by remembering:

- Unset → the importer imports **nothing** and records *why*, so a skipped run is
  visible in the admin rather than looking like a quiet success. An unset boundary is
  ambiguous, and the safe reading of an ambiguous boundary is to import nothing:
  rows written across it have to be hunted down and deleted by hand.
- Set → the first run reaches back to that date and no further, and each
  campaign is re-checked against it rather than trusting Mailchimp's
  `since_send_time` filter (a campaign with no send time would otherwise slip past).

## Stats back to the member timeline

Harbour must stay the complete record of what each person was sent — otherwise the
timeline silently lies every time the office sends from Mailchimp.

Because campaigns are composed there, Harbour never knows about one in advance, so
it **discovers** them: the nightly job lists recently-SENT campaigns, pulls each
one's recipient list, and writes a `member_communications` row per person we can
match by email (kind `mailchimp-campaign`, so the timeline says where it came
from). `mailchimp_campaigns` records each imported campaign's id, when it came
in and how many rows it wrote; Mailchimp's own report holds the opens and clicks.

Idempotent twice over: campaigns already imported are skipped, and a partial unique
index on `member_communications (member_id, external_ref)` makes double-logging
impossible at the database level rather than relying on application logic.
`external_ref` is deliberately generic ("mailchimp:abc123"), so a future extension
writing to a timeline dedupes the same way.

Addresses Mailchimp holds that Harbour doesn't recognise are skipped rather than
inventing member records.

## Build order

1. Framework (registry, settings, admin page, status). Built.
2. Outbound sync + the unsubscribe webhook — together, because the sync without the
   webhook is the compliance hazard described above. Built.
3. Campaign discovery + stats onto the member timeline. Built.
4. ~~"Send with Mailchimp" from the composer~~ — WON'T-DO, see above.

**To switch on:** in Settings → Add-ons, enter the API key and a webhook secret
(Save credentials) and the audience id (Save settings), then turn it on. (Either
credential can still come from the box env instead, `MAILCHIMP_API_KEY` and
`MAILCHIMP_WEBHOOK_SECRET`; the admin wins.) Point a Mailchimp webhook at
`/api/ext/mailchimp/webhook?key=<the secret>` for unsubscribe, cleaned and profile
events.

## Zoom

**What it does when live:** for an online or hybrid event whose platform is set to
Zoom, Harbour creates the meeting when the event is published, keeps its title and
time in step if the event moves, registers each person who books so they get their
OWN join link, and revokes that link when a booking is cancelled. With it off — or
with the event set to Teams, Meet or somewhere else — Harbour just holds the link
the office pastes in.

**Two gates, like every extension**, and the split matters here: the CREATE paths
(the meeting, the registrations, the backfill) need both the switch and the
credentials. Revoke and teardown need only the credentials, deliberately, so that
switching the add-on off can never strand meetings and registrations already made.

**To switch on:** create a **Server-to-Server OAuth** app in the society's Zoom account
(Marketplace → Develop → Build App), which is the only app type that can act for
the account without a person signing in. Copy the Account ID, Client ID, Client
secret and Secret token into Settings → Add-ons → Zoom and turn it on. Nothing else to configure:
the account the app belongs to is the account the meetings appear in.

**The webhook**, `POST /api/zoom/events` (the live attendee count and the
`meeting.ended` trigger), checks each delivery's signature with the app's Secret
Token, from its Feature tab. That is the add-on's `ZOOM_WEBHOOK_SECRET`
credential, **Secret token** in the same form, with an env var of that name as the
fallback. It is required: the add-on does not turn on without it, because the
signed `meeting.ended` delivery is what queues the `zoom-attendance` job, and
Zoom's report that job reads decides attendance and so CPD certificates. Save it before Event
Subscriptions in the Zoom app, because Zoom checks the endpoint when the
subscription is saved.

## Lessons from proving the Mailchimp add-on

- **Mailchimp does not fire webhooks for API-sourced changes.** Unsubscribing a
  contact through the API produces no delivery. Only a change made inside
  Mailchimp (or a hand-made request) exercises the endpoint.
- **A webhook route must be exempt from the app's CSRF origin check.** Mailchimp
  posts `application/x-www-form-urlencoded` with no `Origin` header, which the
  check refuses; a JSON poster such as Zoom never trips it, so whether a webhook
  worked depended on the vendor's content type. The `/api/ext/<key>/webhook`
  convention is exempt as a pattern, with a test that discovers webhook routes
  and asserts each is exempt.
- **Prove a write-back by clearing the row first.** The opt-out write is
  idempotent, so "the row is present" proves nothing; delete it, fire a
  Mailchimp-shaped POST, and check the master switch stayed ON with only
  `newsletter` opted out.
- **Mailchimp rejects non-deliverable domains.** `@example.org` gets
  `400 "Please provide a valid email address."`, so seeded data cannot test a
  sync: use addresses that really exist, against a throwaway audience.
- **The tag prefix is the safety boundary.** Removal only ever touches
  `Harbour:`-prefixed tags.

## Config

```
MAILCHIMP_API_KEY=<key>-<dc>      # the -us17 suffix IS the datacentre for the API host
MAILCHIMP_WEBHOOK_SECRET=<random> # the webhook's ?key=
```
Both are fallbacks: Settings → Add-ons stores either one encrypted, and wins. The
audience id is a DB setting on the extension, set in the admin.

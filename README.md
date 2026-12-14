<h1 align="center">
  <img src="docs/images/harbour-wordmark.svg" alt="Harbour" width="310">
</h1>

<p align="center"><strong>Free, open-source CRM for membership organisations</strong></p>

**Run your website, membership, events, email campaigns and academic journal in
one place.** Harbour collects fees, sends renewal reminders and gives members
access to their benefits automatically.

A member signs in to book a professional development workshop. They get the
member price, and Harbour stops sending them reminders to book. Once the
organiser records attendance, the member can download their certificate from
the same account they use to renew and read your journal.

[![One conference, two sides of membership. Watch the Harbour film (1 minute 42 seconds).](docs/images/harbour-tour.svg)](docs/media/harbour-tour.mp4?raw=1)

[Watch the film](docs/media/harbour-tour.mp4?raw=1) ·
[Read the tour](docs/harbour-tour.md) ·
[Try Harbour yourself](#try-harbour-yourself) ·
[Why choose Harbour?](#why-choose-harbour)

## What Harbour does

### Manage people, membership and money

A member can also be a speaker, donor and committee officer. [One
record](docs/people-model.md) brings together their bookings, payments and
correspondence. Members update their own details and can opt into a directory
visitors can search by name or location. Harbour offsets map pins to protect
private addresses.

Set tiers and prices, collect recurring fees through Stripe or record manual
payments. Harbour follows up on renewals and failed payments. Treasurers can
track subscriptions, ticket sales, donations and Gift Aid.

### Run your website

Use the built-in CMS to draft pages, rearrange menus, organise files and
images, and publish resources for members only. Restore a previous version if
an edit goes wrong. Set search descriptions, redirect old addresses and check
for broken links. Harbour renders pages on the server and generates a sitemap.
Your team can customise the [stylesheets](src/styles/global.css).

### Manage events and bookings

Take proposals, publish a programme and offer member prices, concessions and
waiting lists. Attendees can find bookings and joining links in their account.
Organisers can record attendance, issue certificates and collect feedback.

### Keep your organisation connected

Email one person or send a campaign to a group. Harbour respects each person’s
email preferences and keeps a history of what they received. For a conference
invitation, see how many people clicked and how many went on to book.

### Publish an academic journal

Offer open access or put articles behind a paywall. Active members get the full
archive. **Non-members can buy individual articles or complete issues.**
Readers can search the full text, jump between sections and download available
PDFs.

Manage authors, issues, DOIs and readership reports without a separate Open
Journal Systems installation. The [publishing
tools](scripts/pipeline/README.md) can turn a whole-issue PDF into HTML, PDF
and JATS XML for each article.

### Give each person the right access

A website editor can publish pages, a treasurer can report on income and a
chair can see trends without seeing personal records. Require two-factor
authentication for staff and combine [roles](docs/roles.md) when a volunteer
takes on more than one job. When the next organiser takes over, the bookings
and correspondence are already there.

### Run Harbour through your AI assistant

> Copy last year’s conference as a draft. Keep the ticket prices, speakers
> and booking questions. Draft an invitation for members.

Staff can do this in plain language without opening the admin website. Harbour
has a [built-in Model Context Protocol (MCP) server](docs/agents.md). Connect a
compatible assistant to look up members, edit drafts, prepare events and draft
campaigns.

You decide who can connect and what each assistant can do. An expiring,
revocable key can narrow a staff member’s permissions, never expand them. Staff
can review an agent’s actions in Harbour. Sending a campaign, moving money and
changing permissions still require a person signed in to Harbour.

## Why choose Harbour?

**Outgrown Excel or Google Sheets?** When a payment arrives, the events team,
membership secretary and journal all work from the same membership status.
Nobody has to reconcile three copies of a spreadsheet.

**Moving on from WordPress?** Replace the chain of plugins connecting your
website, subscriptions and ticket sales with [one application and one
database](docs/architecture.md). Members have one sign-in across the site.

**Considering a general-purpose CRM such as Salesforce?** Harbour already
understands tiers, concessions, grace periods and renewals. You can start with
your membership rules and adapt the software as they change.

**Comparing hosted membership services?**
[WildApricot](https://www.wildapricot.com/pricing) prices plans by contact
count. [membermojo](https://membermojo.co.uk/mm/pricing) uses member limits.
Harbour has **no per-member charges or licence fees**. You choose where you
host your records and backups, and you keep the software even if the project
stops releasing updates.

**Need to work differently?** Write an [extension](docs/extensions.md), add a
report or change how applications are approved. The [Apache 2.0
licence](LICENSE) lets you adapt even the core workflows without seeking a
supplier’s approval. Keep changes private or contribute them back.

### Keep running through interruptions

If Stripe sends the same payment notification twice, Harbour records the
payment once. If the server restarts during a campaign, Harbour picks up with
recipients still in the queue.

When a volunteer or developer moves on, the [architecture
guide](docs/architecture.md) and [operating instructions](docs/self-hosting.md)
help the next person take over. You can [export your membership
records](docs/data-export.md) at any time.

## Try Harbour yourself

[Run Harbour locally](docs/getting-started.md) with 700 fictional members,
six events and 21 articles across six journal issues. Try both sides of the
system with sample staff and member accounts. No payment or email service
is needed.

### Hosting and costs

Self-hosting means you or your hosting partner run Harbour under your own
domain and look after updates, backups and recovery. For a small installation,
budget around **£20 a month** for a virtual server, plus your domain, backups,
email delivery and payment processing. See the [self-hosting
guide](docs/self-hosting.md) for requirements and configuration.

## Develop and contribute

We welcome contributions. [Open an
issue](https://github.com/Pharkie/harbour/issues) to report a bug with
fictional data or describe a task your organisation needs to do. Please [report
security concerns privately](SECURITY.md).

To improve the documentation, fix a bug or build a feature, read the
[contribution guidelines](CONTRIBUTING.md) and send a pull request. For a
larger change, open an issue first so we can discuss the approach together.

[Apache 2.0 licence](LICENSE) · [Notices](NOTICE)

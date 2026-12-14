<h1 align="center">
  <img src="docs/images/harbour-wordmark.svg" alt="Harbour" width="310">
</h1>

<p align="center"><strong>Free, open-source CRM for membership organisations</strong></p>

<p align="center">
  <a href="#try-harbour-yourself">Try Harbour yourself</a> ·
  <a href="#why-choose-harbour">Why choose Harbour?</a> ·
  <a href="#hosting-and-costs">Hosting and costs</a>
</p>

**Run your membership, events, email campaigns and academic journal in one
place.** Harbour handles recurring payments, renewal reminders and member
access automatically, so your team spends less time keeping systems in sync.

A member joins on your website, books a conference at the member rate and
reads the latest issue of your journal with the same sign-in. When they
renew, their benefits continue without anyone updating a mailing list,
ticketing system or journal subscription by hand.

Harbour also handles the interruptions. If Stripe sends the same payment
notification twice, Harbour records the payment once. If the server restarts
halfway through a campaign, Harbour picks up with the recipients still in
the queue.

## What Harbour does

- **Manage people in one place.** A member can also be a speaker, donor and
  committee officer. [One record](docs/people-model.md) connects their
  bookings, payments and correspondence. Members can update their own details
  online.
- **Collect fees and manage renewals.** Set membership tiers and prices.
  Stripe collects recurring fees automatically. Harbour sends reminders and
  tracks overdue renewals and failed payments. Treasurers can report on
  subscriptions, ticket sales and donations, and manage Gift Aid.
- **Manage events and bookings.** Offer member and public prices, concessions
  and waiting lists. Attendees can find bookings and joining links in their
  account. Organisers can record attendance and collect feedback.
- **Keep your organisation connected.** Send a personal email or a campaign
  to a group. Each person’s record holds their message history, consent and
  unsubscribe preferences.
- **Publish an academic journal.** Make articles open access or put them
  behind a paywall. Active members get the full archive. **Non-members can
  buy a single article or a complete issue** without joining. Manage authors,
  issues and DOIs, and track readership without a separate Open Journal
  Systems (OJS) installation. Readers can search the full text, jump between
  sections and download available PDFs. The [publishing tools](scripts/pipeline/README.md)
  turn a whole-issue PDF into HTML, PDF and JATS XML for each article.
- **Publish a searchable member directory.** Members choose whether to
  appear. Visitors can search by name or location. Harbour offsets map pins
  to protect exact addresses. The included directory has practice-specific
  filters for therapists.
- **Set fine-grained permissions.** A conference organiser can manage just
  the conference. A committee chair can see trends without opening individual
  records. Combine [staff roles](docs/roles.md) when one person has several jobs.

![Illustration of the Renewals due report and Ruth Marchant’s record. Her renewal date has passed, but her membership is still active during the grace period.](docs/images/renewals.svg)

*Illustrated walkthrough using fictional data. A membership secretary opens
the renewals report to answer a member’s question about her status.*

## Why choose Harbour?

**Outgrown Excel or Google Sheets?** When a member renews, who updates the
spreadsheet, takes them off the reminder list and tells the events team?
Harbour records the payment and updates the membership everyone works from.
The next reminder and the next ticket price both reflect that change.

**Moving on from WordPress?** If you rely on several plugins for subscriptions,
event tickets and member-only content, Harbour brings those jobs into one
application. You can publish a new issue of your journal without maintaining
a separate link between the journal and your membership system.

**Considering a general-purpose CRM such as Salesforce?** If the cost of
building a membership system around a CRM puts it out of reach, start with
one designed for membership. Harbour already understands membership tiers,
grace periods, concessions and renewals.

**Need to do something your own way?** Harbour is open source. Your team
can change how applications are approved, build a report for your committee
or write an [extension](docs/extensions.md) to connect another service.
You have the full source code, so you can change even the core workflows
without waiting for a supplier’s approval. Keep changes private or
[contribute them back](#develop-and-contribute).

### Comparing hosted membership services

If you’re weighing up WildApricot or membermojo, consider how your costs
and options might change as your organisation grows.

- **Grow without licence fees.** [WildApricot](https://www.wildapricot.com/pricing)
  prices plans by contact count. [membermojo](https://membermojo.co.uk/mm/pricing)
  uses member limits. Harbour charges no licence fees, whether you add
  a thousand members or give another volunteer staff access.
- **Choose where your records live.** [membermojo uses UK data centres](https://membermojo.co.uk/mm/help/sub-processors).
  [WildApricot says personal data may be stored in the US](https://www.wildapricot.com/legal-center/privacy-policy).
  With Harbour, your organisation chooses the country and provider for
  its membership database and backups.
- **Keep running on your own terms.** If a closed-source service raises
  prices or shuts down, moving can mean rebuilding years of work. With
  Harbour you keep the software and your data. You can change hosts, hire
  another developer or maintain your own version even if this project
  stops releasing updates.

## Try Harbour yourself

Run Harbour on your computer with 700 fictional members, six events and a
journal containing six issues and 21 articles. There’s no hosted demo yet.

You’ll need [Bun](https://bun.sh), Git and Docker with Compose. You can try
the software without external accounts. Without Stripe, people can reserve
a place. Without Amazon SES, Harbour records messages locally.

Run these commands in a fresh checkout on macOS or Linux. They put uploads
in a local folder and enable the optional journal before loading the demo.

```bash
git clone https://github.com/Pharkie/harbour.git
cd harbour
bun install
sed 's|^STORAGE_DIR=.*|STORAGE_DIR=./.dev-uploads|' .env.example > .env
sed 's/journal: false/journal: true/' src/site/config.example.ts > src/site/config.ts
docker compose up -d --wait postgres
bun run db:migrate
bun run db:seed
bun run dev
```

Open [Harbour](http://localhost:4321) and [sign in](http://localhost:4321/sign-in)
with a [demo account](docs/roles.md#local-development-logins). The superadmin
can explore every section. Keep these accounts on your local machine.

### Configure Harbour

Set your organisation’s name, domain and address in `src/site/config.ts`.
The [example configuration](src/site/config.example.ts) starts with these
modules switched off. The local demo enables the journal.

| Enable | Adds |
| --- | --- |
| `modules.journal` | Journal issues, articles, DOIs, OAI harvesting and readership reports |
| `modules.ukcp` | UKCP renewals, five-year re-accreditation, CPD and the register |
| `modules.circular` | Printed newsletter subscriptions, a postal list and an editor role |

Staff who use an AI assistant can [connect it through MCP](docs/agents.md)
with their own role’s permissions.

## Hosting and costs

Run Harbour under your own domain. The [Apache 2.0 licence](LICENSE) lets
you use and modify the software. You can [export your membership records](docs/data-export.md)
at any time.

For a small installation, budget around **£20 a month** for a Linux virtual
server. Start with 2 vCPUs and 4 GB of RAM if you build the Docker image
elsewhere. Hosting and email costs vary with usage.

Allow for your domain, off-site backups, Amazon SES email delivery and Stripe
payment processing. Your email and payment providers have their own policies
on where they process data.

Self-hosting means taking responsibility for updates, backups and recovery.
A hosted plan may cost less for a small club without technical support.
If your team or hosting partner is comfortable with Linux, Docker and
PostgreSQL, see the [self-hosting guide](docs/self-hosting.md).

## Develop and contribute

We welcome contributions to Harbour, from clearer instructions and bug
reports to new features and extensions. Read the
[contribution guidelines](CONTRIBUTING.md) to get started.

- **Report a problem.** [Open an issue](https://github.com/Pharkie/harbour/issues)
  with the steps to reproduce it, what you expected and what happened.
  Use fictional data. [Report security concerns privately](SECURITY.md).
- **Suggest a change.** Describe the task your organisation needs to do
  and where you get stuck. For a larger change, open an issue first so we
  can discuss the approach before you spend time building it.
- **Submit a pull request.** [Set up Harbour locally](#try-harbour-yourself),
  make your change on a branch and sign off each commit with `git commit -s`.
  Explain what changed and how you tested it. Include a regression test for a
  bug fix or a screenshot for a visual change.

The [architecture guide](docs/architecture.md) and
[coding conventions](docs/conventions.md) explain where to make changes.
Run the checks relevant to your work before opening a pull request.

```bash
bun run test        # Vitest unit and integration tests
bun run typecheck   # Astro and TypeScript
bun run lint
bun run test:e2e    # Playwright against a development database
```

Harbour has one maintainer, so reviews can take a little time.

## Licence

[Apache 2.0](LICENSE) · [Notices](NOTICE)

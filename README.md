<h1 align="center">
  <img src="docs/images/harbour-wordmark.svg" alt="Harbour" width="310">
</h1>

<p align="center"><strong>Free, open-source CRM for membership organisations</strong></p>

<p align="center">
  <a href="#try-harbour-locally">Try locally</a> ·
  <a href="#publish-an-academic-journal">Journal publishing</a> ·
  <a href="#hosting-and-costs">Hosting and costs</a>
</p>

Harbour gives professional associations, learned societies and member
networks one place to manage people, collect fees, take event bookings,
send email campaigns and publish an academic journal.

**Change your hosting provider or your developer without changing your
membership system.** You run Harbour on a server you choose, keep the
source code and pay no software licence fees, however many members join.

## Why choose Harbour?

**Moving on from WordPress?** If you depend on separate plugins for
subscriptions, tickets and member-only content, Harbour can replace that
combination with one application. A member joins on your website, books a
conference at the member rate and reads the latest journal issue with the
same sign-in. Renewing keeps those benefits up to date automatically.

**Outgrown spreadsheets?** If the cost of adapting a general-purpose CRM
such as Salesforce puts it out of reach, start with a system built for
membership. Tiers, recurring payments, renewal reminders and a searchable
directory are ready to try with [sample data](#try-harbour-locally).

**Comparing hosted membership services?** A subscription buys convenience.
A small club may spend less on a hosted plan than on its own server.
Before signing up, consider what happens if fees rise, your membership
doubles or the supplier retires the product.

- **Growth.** [WildApricot](https://www.wildapricot.com/pricing) prices
  plans by contact count. [membermojo](https://membermojo.co.uk/mm/pricing)
  uses member limits. With Harbour, adding a thousand members or another
  administrator never moves you to a higher software plan. Hosting and
  email costs still depend on usage.
- **Data location.** [membermojo uses UK data centres](https://membermojo.co.uk/mm/help/sub-processors).
  [WildApricot says personal data may be stored in the US](https://www.wildapricot.com/legal-center/privacy-policy).
  With Harbour you choose the country and provider for your database and
  backups. Check payment and email providers separately.
- **Continuity.** If a closed-source service shuts down, a data export can
  help you move, but you still need a replacement system. With Harbour you
  have the source code as well as the data. You can move the installation
  to another host, hire a different developer or maintain your own version
  even if this project stops releasing updates.

The trade-off is responsibility for maintenance. If you want someone else
to handle every update and restore, budget for a managed installation or
choose a hosted service.

## What Harbour does

- **Manage people in one place.** A member can also be a speaker, donor and
  committee officer. [One record](docs/people-model.md) connects their
  bookings, payments and correspondence. Members can update their own details
  online.
- **Collect fees and manage renewals.** Set membership tiers and prices.
  Stripe collects recurring fees automatically. Harbour sends renewal
  reminders and tracks overdue renewals and failed payments. Treasurers can
  report on income from subscriptions, ticket sales and donations, and manage
  Gift Aid.
- **Manage events and bookings.** Offer member and public prices,
  concessions and waiting lists. Attendees can find their bookings and
  online joining links in their account. Organisers can record attendance
  and collect feedback.
- **Keep your organisation connected.** Email one person or send a campaign
  to a group. Harbour keeps message history, consent and unsubscribe
  preferences with each person’s record.
- **Publish a searchable member directory.** Let visitors find members by
  name or location. Members choose whether to appear. Harbour obscures exact
  locations by deliberately offsetting each map pin. The included directory
  is designed for therapists and uses practice-specific filters.
- **Set fine-grained permissions.** A conference organiser can manage just
  the conference. A committee chair can see trends without opening individual
  records. Combine [staff roles](docs/roles.md) when one person has several jobs.

## Publish an academic journal

Harbour can publish and host your journal without a separate installation of
Open Journal Systems (OJS). Make articles open access or include them in
membership. Harbour checks access against the same membership record used
for renewals and event prices.

**For readers**, full-text search reaches inside articles across the archive.
Narrow results by decade, article type or access, then read in the browser,
jump between sections or download a PDF where available.

**For editorial teams**, manage issues, articles, authors and DOIs, and see
which articles people read. The [publishing tools](scripts/pipeline/README.md)
can turn a whole-issue PDF into individual articles in HTML, PDF and JATS XML.

## See how the records connect

**Illustrated walkthrough with fictional data.** This simplified animation
shows the staff interface with Journal enabled. Harbour sends reminders
automatically. Staff can open a renewal to answer a member’s question.

![Illustration of the Renewals due report and Ruth Marchant’s record. Her renewal date has passed, but her membership is still active during the grace period.](docs/images/renewals.svg)

## Hosting and costs

Run one installation under your own domain. The [Apache 2.0 licence](LICENSE)
lets you use and modify Harbour. You can [export your membership records](docs/data-export.md)
at any time.

You’ll need someone comfortable administering Linux, Docker and PostgreSQL
to handle updates, backups and recovery. As a starting point, budget
**£20 a month** for a Linux virtual server. A small installation can run on
2 vCPUs and 4 GB of RAM if you build the Docker image elsewhere.

Budget separately for your domain, off-site backups, Amazon SES email
delivery and Stripe payment processing. See the
[self-hosting guide](docs/self-hosting.md) for the production setup.

## Try Harbour locally

There’s no hosted demo yet. Run Harbour on your own machine to explore
700 fictional members, six events and a journal with six issues and 21 articles.
You need [Bun](https://bun.sh), Git and Docker
with Compose. No external accounts are required. Without Stripe, people can
reserve a place. Without Amazon SES, Harbour records messages locally.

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

### Three things to try

1. **Read an article.** Visit the [local journal](http://localhost:4321/journal)
   and search for **Bowlby**. Open *Mourning as a mode of attention*. The
   match is in the article text, outside its title and abstract.
2. **Answer a membership question.** [Sign in](http://localhost:4321/sign-in)
   with the local [superadmin login](docs/roles.md#local-development-logins).
   Choose **Open the admin → People** and search for **Ruth Marchant**.
   Compare her renewal date with her active status. She’s in her grace period.
3. **Explore the editor’s view.** Choose **Journal** and open an issue.
   Compare it with the reader’s view, then try the
   [journal admin login](docs/roles.md#local-development-logins) to see
   how the navigation changes with the role.

Keep demo accounts on your local machine.

## Configure Harbour

Set your organisation’s name, domain and address in `src/site/config.ts`.
The [example configuration](src/site/config.example.ts) starts with these
modules switched off. The demo above enables the first one.

| Enable | Adds |
| --- | --- |
| `modules.journal` | Journal issues, articles, DOIs, OAI harvesting and readership reports |
| `modules.ukcp` | UKCP renewals, five-year re-accreditation, CPD and the register |
| `modules.circular` | Printed newsletter subscriptions, a postal list and an editor role |

Staff who use an AI assistant can [connect it through MCP](docs/agents.md)
with their own role’s permissions.

## Develop and contribute

Harbour uses TypeScript, Bun, Astro, React and PostgreSQL with Drizzle.
The optional journal pipeline uses Python. See the
[architecture](docs/architecture.md) and [coding conventions](docs/conventions.md).

```bash
bun run test        # Vitest unit and integration tests
bun run typecheck   # Astro and TypeScript
bun run lint
bun run test:e2e    # Playwright against a development database
```

Built for a UK learned society, Harbour has one maintainer who reviews
contributions as time allows. If you’re evaluating it for your organisation,
[open an issue](https://github.com/Pharkie/harbour/issues) and tell us which
part of your membership work you’d like to try. Use fictional examples.

[Contributions](CONTRIBUTING.md) require a DCO sign-off. Please
[report security concerns privately](SECURITY.md).

## Licence

[Apache 2.0](LICENSE) · [Notices](NOTICE)

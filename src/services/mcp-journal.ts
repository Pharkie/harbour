import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { baseUrl } from "../lib/env.js";
import { mcpToolRequest } from "../lib/mcp-tools.js";
import { ARTICLE_LIVE_FLAG, ARTICLES_LIVE_FLAG, AUTHOR_ACTIONS, ISSUE_ACTIONS, ISSUE_CALL_ACTIONS, ISSUE_LIVE_FLAG } from "../lib/mcp-tools/journal.js";
import { CALL_OFFSETS } from "../lib/scheduled-emails.js";
import { CITATION_KINDS } from "../lib/journal-references.js";
import { issueName, issueRef } from "../lib/issue-name.js";
import { importedNote } from "../lib/journal-stats.js";
import { PDF_UPLOADS } from "./agent-uploads.js";
import { assertSection, ServiceError } from "./authz.js";
import { day, READ_ONLY, screened, UNTRUSTED, untrusted, uuid, WRITE_ARGS, type McpCaller, INLINE_BASE64_MAX, INLINE_NOTE } from "./mcp-shared.js";

// THE MCP ENDPOINT'S JOURNAL TOOLS (services/mcp.ts): the articles, issues
// and authors as the Journal screens read them, DOIs and readership, and an
// author's name and an issue's closing day (phase B,
// services/agent-changes.ts).

const LIST_MAX = 200;
const issueNumber = { volume: z.number().int().min(1).max(999).optional(), number: z.number().int().min(1).max(99).optional() };

/** The issue a volume and number name, as the Journal screen lists it. */
async function issueByNumber(actor: McpCaller["actor"], volume: number, number: number) {
  const { listIssuesForAdmin } = await import("./journal.js");
  const found = (await listIssuesForAdmin(actor)).find((i) => i.volume === volume && i.number === number);
  if (!found) throw new ServiceError("not_found", `No issue ${volume}.${number} in Harbour.`);
  return found;
}

/** A small PDF inline; a larger one goes by upload_link. */

export function registerJournalTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;

  server.registerTool(
    "journal_build",
    {
      description: `A PDF build from upload_journal_pdf, with what its screen shows before publishing: with article_id, that article's new PDF (checks, refusals, before and after counts, what was read off it, renditions it would overwrite); without, the latest whole-issue build (status, contents, log, then its plan, warnings and findings). Reading starts nothing and changes nothing: when a stage is still to run it says so, and opening the page carries it on. Answers what is left to do and harbour_link, the page where a person does it: publishing is theirs. Text comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { article_id: uuid.optional() },
    },
    (args) =>
      screened(caller, "journal_build", args, async () => {
        const { journalBuild } = await import("./agent-journal-build.js");
        return journalBuild(actor, args.article_id);
      }),
  );

  server.registerTool(
    "publish_journal_build",
    {
      description: "Always refused: publishing a journal build registers DOIs at Crossref and can't be undone, so a person does it in Harbour. The refusal gives the page's address (article_id for an article's build; none for an issue's).",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { article_id: uuid.optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "publish_journal_build", args, async () => {
        const { refusePublish } = await import("./agent-journal-build.js");
        return refusePublish(args.article_id);
      }),
  );

  server.registerTool(
    "journal_articles",
    {
      description: `The journal's articles. With id, one article in full: title, subtitle, abstract, authors, issue, section, printed pages, DOI and where it stands, access, published date, its files, a reviewed book's details, earlier versions and how many references; with references true too, each reference with its id and kind. Otherwise the articles matching search (part of a title, an author, an issue or a DOI), issue (volume and number) and access, newest first, with how many match. Titles, abstracts and names come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: {
        id: uuid.optional(),
        references: z.boolean().optional(),
        search: z.string().min(2).max(200).optional(),
        ...issueNumber,
        access: z.enum(["open", "paywall"]).optional(),
        limit: z.number().int().min(1).max(LIST_MAX).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    (args) =>
      screened(caller, "journal_articles", args, async () => {
        const { getArticleForAdmin, listArticlesForAdmin, listSectionsForAdmin } = await import("./journal.js");
        if (args.id) {
          const a = await getArticleForAdmin(actor, args.id);
          if (!a) throw new ServiceError("not_found", "No article with that id in Harbour.");
          const { listArticleRevisions } = await import("./article-revisions.js");
          const [revisions, sections] = await Promise.all([listArticleRevisions(actor, a.id), listSectionsForAdmin(actor)]);
          const reviewed = a.reviewedWorkTitle
            ? { title: a.reviewedWorkTitle, authors: a.reviewedWorkAuthors, publisher: a.reviewedWorkPublisher, year: a.reviewedWorkYear, isbn: a.reviewedWorkIsbn }
            : null;
          return {
            id: a.id,
            title: untrusted(a.title),
            subtitle: untrusted(a.subtitle),
            abstract: untrusted(a.abstract),
            authors: a.authors.map((p) => ({ author_id: p.id, name: untrusted(p.name), ...(p.printedName ? { printed_as: untrusted(p.printedName) } : {}) })),
            issue: a.issueRef,
            section: untrusted(sections.find((s) => s.id === a.sectionId)?.title),
            first_page: a.firstPage,
            last_page: a.lastPage,
            doi: a.doi,
            doi_status: a.doiStatus ?? "none",
            doi_error: a.doiError,
            access: a.access,
            published: a.publishedDate,
            has_full_text: Boolean(a.bodyHtml),
            has_pdf: a.hasPdf,
            files: a.galleys.map((g) => ({ format: g.format, label: g.label })),
            reviewed_work: reviewed,
            reference_count: a.references.length,
            ...(args.references ? { references: a.references.map((r) => ({ id: r.id, text: untrusted(r.text), kind: r.kind, doi: r.doi })) } : {}),
            earlier_versions: revisions.map((r) => ({ when: r.supersededAt, title: untrusted(r.title), reason: r.reason, replaced_by: r.supersededByLabel })),
            harbour_link: `${baseUrl()}/admin/journal/${a.id}`,
          };
        }
        let rows = await listArticlesForAdmin(actor);
        if (args.volume !== undefined || args.number !== undefined) {
          if (args.volume === undefined || args.number === undefined) throw new ServiceError("invalid", "Give an issue's volume and number together.");
          const ref = issueName(await issueByNumber(actor, args.volume, args.number));
          rows = rows.filter((r) => r.issueRef === ref);
        }
        if (args.access) rows = rows.filter((r) => r.access === args.access);
        const needle = args.search?.trim().toLowerCase();
        if (needle) rows = rows.filter((r) => [r.title, r.byline, r.issueRef, r.doi ?? ""].some((t) => t.toLowerCase().includes(needle)));
        const offset = args.offset ?? 0;
        return {
          count: rows.length,
          articles: rows.slice(offset, offset + (args.limit ?? 50)).map((r) => ({ id: r.id, title: untrusted(r.title), byline: untrusted(r.byline), issue: r.issueRef, access: r.access, doi: r.doi, published: r.published })),
          harbour_link: `${baseUrl()}/admin/journal`,
        };
      }),
  );

  server.registerTool(
    "journal_issues",
    {
      description: `The journal's issues, newest first, each with its number, title, published date and how many articles it holds: every one, or the newest limit. With volume and number (36.2 is volume 36, number 2), that issue in full: its title, editors, published date, the day submissions close, its DOI, its articles in running order with each one's section, access and DOI, its calls for contributions (each email, when it goes, its audience and where it stands), and the audiences a new call may go to. Titles, editors and audience names come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { ...issueNumber, limit: z.number().int().min(1).max(200).optional() },
    },
    (args) =>
      screened(caller, "journal_issues", args, async () => {
        const { getIssueForAdmin, listIssuesForAdmin } = await import("./journal.js");
        if (args.volume === undefined && args.number === undefined) {
          const issues = await listIssuesForAdmin(actor);
          return {
            count: issues.length,
            issues: issues.slice(0, args.limit ?? issues.length).map((i) => ({ id: i.id, issue: issueRef(i), title: untrusted(i.title), published: i.published, articles: i.articleCount })),
            harbour_link: `${baseUrl()}/admin/journal`,
          };
        }
        if (args.volume === undefined || args.number === undefined) throw new ServiceError("invalid", "Give an issue's volume and number together.");
        const found = await issueByNumber(actor, args.volume, args.number);
        const issue = await getIssueForAdmin(actor, found.id);
        if (!issue) throw new ServiceError("not_found", `No issue ${args.volume}.${args.number} in Harbour.`);
        const { listIssueCalls } = await import("./journal-calls.js");
        const { listJournalCallAudiences } = await import("./campaigns-audience.js");
        const calls = await listIssueCalls(actor, issue.id);
        const audiences = await listJournalCallAudiences(actor, "journal").catch(() => []);
        return {
          id: issue.id,
          issue: `${args.volume}.${args.number}`,
          title: untrusted(issue.title),
          editors: untrusted(issue.editors),
          published: issue.publishedDate,
          submissions_close: issue.submissionsCloseDate || null,
          doi: issue.doi,
          doi_status: issue.doiStatus ?? "none",
          articles: issue.articles.map((a) => ({ id: a.id, title: untrusted(a.title), section: untrusted(a.section), access: a.access, doi: a.doi, doi_status: a.doiStatus ?? "none" })),
          calls: calls.map((c) => ({ id: c.id, kind: c.template, label: c.templateLabel, days_before_close: c.offsetDays, sends_at: c.sendAt, status: c.status, audience: untrusted(c.audienceLabel), reaches: c.recipientCount, sent: Boolean(c.sentAt) })),
          // The views a new call may go to, as the issue page offers them: a
          // journal admin at View gets none, and adds none.
          call_audiences: audiences.map((a) => ({ key: a.key, name: untrusted(a.name) })),
          harbour_link: `${baseUrl()}/admin/journal/issues/${issue.id}`,
        };
      }),
  );

  server.registerTool(
    "journal_authors",
    {
      description: `The journal's authors, by name, each with their affiliation, ORCID and how many articles they are on; name narrows the list to names containing it. With id, one author with every article they are on and the earlier names that now lead to them. Names, affiliations and titles come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: {
        id: uuid.optional(),
        name: z.string().min(2).max(200).optional(),
        limit: z.number().int().min(1).max(LIST_MAX).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    (args) =>
      // A key reads an author as the byline publishes them, with no link to a
      // member (services/journal-authors.ts): no person's record, so nothing
      // toward the key's people cap.
      screened(caller, "journal_authors", args, async () => {
        const { getAuthorForAdmin, listAuthorsForAdmin } = await import("./journal-authors.js");
        if (args.id) {
          const a = await getAuthorForAdmin(actor, args.id);
          if (!a) throw new ServiceError("not_found", "No author with that id in Harbour.");
          return {
            author_id: a.id,
            name: untrusted(a.name),
            affiliation: untrusted(a.affiliation),
            orcid: a.orcid,
            articles: a.articles.map((x) => ({ id: x.id, title: untrusted(x.title), issue: x.issueRef, published: x.published })),
            earlier_names: a.aliases.map((x) => untrusted(x.name)),
            also_published_as: a.printedNames.map((x) => untrusted(x)),
            harbour_link: `${baseUrl()}/admin/journal/authors/${a.id}`,
          };
        }
        let rows = await listAuthorsForAdmin(actor);
        const needle = args.name?.trim().toLowerCase();
        if (needle) rows = rows.filter((r) => r.name.toLowerCase().includes(needle));
        const offset = args.offset ?? 0;
        return {
          count: rows.length,
          authors: rows.slice(offset, offset + (args.limit ?? 50)).map((r) => ({ author_id: r.id, name: untrusted(r.name), affiliation: untrusted(r.affiliation), orcid: r.orcid, articles: r.articleCount })),
          harbour_link: `${baseUrl()}/admin/journal/authors`,
        };
      }),
  );

  server.registerTool(
    "issue_articles_without_doi",
    {
      description: `The articles in one journal issue whose DOI is not registered with Crossref, by the issue's volume and number (36.2 is volume 36, number 2): each article's title, its DOI if it has one, and where it stands (assigned, submitted, error, stale, or none). An article's title comes back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { volume: z.number().int().min(1).max(999), number: z.number().int().min(1).max(99) },
    },
    (args) =>
      screened(caller, "issue_articles_without_doi", args, async () => {
        const { getIssueForAdmin, listIssuesForAdmin } = await import("./journal.js");
        const found = (await listIssuesForAdmin(actor)).find((i) => i.volume === args.volume && i.number === args.number);
        if (!found) throw new ServiceError("not_found", `No issue ${args.volume}.${args.number} in Harbour.`);
        const issue = await getIssueForAdmin(actor, found.id);
        if (!issue) throw new ServiceError("not_found", `No issue ${args.volume}.${args.number} in Harbour.`);
        const missing = issue.articles.filter((a) => a.doiStatus !== "registered");
        return {
          issue: `${args.volume}.${args.number}`,
          articles_in_issue: issue.articles.length,
          count: missing.length,
          harbour_link: `${baseUrl()}/admin/journal/issues/${issue.id}`,
          articles: missing.map((a) => ({ id: a.id, title: untrusted(a.title), doi: a.doi, doi_status: a.doiStatus ?? "none" })),
        };
      }),
  );

  server.registerTool(
    "journal_readership",
    {
      description:
        `Journal readership: the most-read articles over a range ("30d", "12m" or "all"; 12m if none), with page views (the abstract opened), full-text reads and downloads. Or, with article (part of a title or an author's name), the matching articles' page views and full-text reads over the last 12 months. Or, with an issue's volume and number (37.2 is volume 37, number 2), that issue's totals over the last 12 months (its articles' page views and full-text reads, and its whole-issue PDF) and each of its articles, most read first. Counts are of real browsers; note says when figures from before Harbour were imported from Umami. An article's title and byline come back as {"${UNTRUSTED}": ...}.`,
      annotations: READ_ONLY,
      inputSchema: { range: z.enum(["30d", "12m", "all"]).optional(), article: z.string().min(2).max(200).optional(), ...issueNumber },
    },
    (args) =>
      screened(caller, "journal_readership", args, async () => {
        assertSection(actor, "journal", "read");
        const ref = args.article?.trim().match(/^(\d+)\.(\d+)$/);
        if (ref) throw new ServiceError("invalid", `article takes part of a title or an author's name. For issue ${ref[1]}.${ref[2]}, give volume ${ref[1]} and number ${ref[2]}.`);
        if ((args.volume === undefined) !== (args.number === undefined)) throw new ServiceError("invalid", "Give an issue's volume and number together (37.2 is volume 37, number 2).");
        if (args.volume !== undefined && (args.article || args.range)) throw new ServiceError("invalid", "Give an issue, an article or a range, one at a time.");
        if (args.volume !== undefined && args.number !== undefined) {
          const { getIssueForAdmin, listIssuesForAdmin } = await import("./journal.js");
          const { getArticleUsage, getIssueUsage } = await import("./journal-stats.js");
          const found = (await listIssuesForAdmin(actor)).find((i) => i.volume === args.volume && i.number === args.number);
          const issue = found && (await getIssueForAdmin(actor, found.id));
          const usage = issue && (await getIssueUsage(actor, issue.id));
          if (!issue || !usage) throw new ServiceError("not_found", `No issue ${args.volume}.${args.number} in Harbour.`);
          const articles = [];
          for (const a of issue.articles) {
            const u = await getArticleUsage(actor, a.id);
            if (u) articles.push({ id: a.id, title: untrusted(a.title), page_views: u.pageViews, fulltext_views: u.fulltextViews });
          }
          articles.sort((x, y) => y.page_views - x.page_views);
          return {
            issue: `${args.volume}.${args.number}`,
            period: "the last 12 months",
            totals: { page_views: usage.pageViews, fulltext_views: usage.fulltextViews, issue_pdf_views: usage.issuePdfViews },
            articles,
            harbour_link: `${baseUrl()}/admin/journal/issues/${issue.id}`,
            note: importedNote(usage.importedBefore),
          };
        }
        if (args.article) {
          const { getArticleBySlug, searchArticlesFaceted } = await import("./journal.js");
          const { getArticleUsage } = await import("./journal-stats.js");
          const found = await searchArticlesFaceted({ q: args.article, limit: 5 });
          const articles = [];
          let imported: string | null = null;
          for (const hit of found.entries) {
            const art = await getArticleBySlug(hit.slug);
            const usage = art ? await getArticleUsage(actor, art.id) : null;
            if (!art || !usage) continue;
            if (usage.importedBefore && (!imported || usage.importedBefore > imported)) imported = usage.importedBefore;
            articles.push({ id: art.id, title: untrusted(hit.title), byline: untrusted(hit.byline), issue: hit.ref, page_views: usage.pageViews, fulltext_views: usage.fulltextViews });
          }
          return { period: "the last 12 months", matched: found.total, articles, note: importedNote(imported) };
        }
        const { getJournalStats } = await import("./journal-stats.js");
        const stats = await getJournalStats(actor, args.range ?? "12m");
        return {
          range: stats.range,
          totals: { page_views: stats.totals.pageViews, fulltext_views: stats.totals.fulltextViews, issue_pdf_views: stats.totals.issuePdfViews },
          top_articles: stats.topArticles.slice(0, 10).map((a) => ({ id: a.id, title: untrusted(a.title), byline: untrusted(a.byline), issue: a.issueRef, page_views: a.pageViews, fulltext_views: a.fulltextViews, downloads: a.downloads })),
          note: importedNote(stats.importedBefore),
        };
      }),
  );

  server.registerTool(
    "rename_journal_author",
    {
      description: `Correct an author's name on every journal article they are on: the name as the journal has it now, and as it should be. Two authors with the same name are merged in Harbour. Article titles come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { name: z.string().min(2).max(200), new_name: z.string().min(2).max(200), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "rename_journal_author", args, async () => {
        const { renameJournalAuthor } = await import("./agent-changes.js");
        // Another author's name, from Harbour's records, is still text
        // somebody typed: an author-clash refusal marks it.
        const done = await renameJournalAuthor(actor, args).catch((e: unknown) => {
          if (e instanceof ServiceError && e.code === "invalid" && e.message.includes("already holds")) {
            throw new ServiceError("invalid", JSON.stringify({ error: `Another author in Harbour already holds that name. Merge the two in Harbour: ${baseUrl()}/admin/journal/authors`, detail: untrusted(e.message) }));
          }
          throw e;
        });
        return {
          renamed: true,
          author_id: done.authorId,
          name: untrusted(done.name),
          articles: done.articles.map((a) => ({ id: a.id, title: untrusted(a.title) })),
          harbour_link: `${baseUrl()}/admin/journal/authors/${done.authorId}`,
          not_changed: "The article files and the issue PDF, and a DOI already deposited with Crossref, keep the old spelling.",
        };
      }),
  );

  server.registerTool(
    "set_submissions_close",
    {
      description:
        "Change the day submissions close for a journal issue, by its volume and number (37.2 is volume 37, number 2), as YYYY-MM-DD. Its scheduled calls for contributions move with it, save one whose day was set by hand and still falls before.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { volume: z.number().int().min(1).max(999), number: z.number().int().min(1).max(99), close_date: day, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "set_submissions_close", args, async () => {
        const { changeSubmissionsClose } = await import("./agent-changes.js");
        const done = await changeSubmissionsClose(actor, args);
        return { changed: true, issue: done.issue, submissions_close: done.closes, harbour_link: `${baseUrl()}/admin/journal/issues/${done.issueId}` };
      }),
  );

  server.registerTool(
    "change_article",
    {
      description: `Change a journal article, by article_id, as its page in Harbour saves it, giving only what to change: title, subtitle, abstract (plain text, no links), access (open or paywall), published_date (YYYY-MM-DD; it is on the site from that day; null takes it off), issue (volume and number, or null), section (its name, or null), the reviewed book's details (reviewed_title, reviewed_authors, reviewed_publisher, reviewed_year, reviewed_isbn) authors (the whole byline, in order: each an author_id from journal_authors, or new_name for an author not yet in Harbour), and first_page and last_page (the printed pages; null for both when it has none). Pages sent alone are never deposited, so they run at once on a published article too, with Undo: a deposited DOI then reads stale in Harbour until the article is next saved there. reference_id (from journal_articles with references true) and reference_kind, in a call of their own, correct what one reference is, which decides what is italic and quoted in it: nothing is deposited, and it runs at once with Undo. With no article_id, adds a new article with that title, off the site until it has a published date. Saving deposits the article's DOI with Crossref again, as every save in Harbour does; deposit_doi true does that alone, with nothing changed. A registered DOI can be corrected but never withdrawn. Harbour mints the DOI, so a key never sets one; the PDF is upload_journal_pdf, and the full text and the article's address are changed in Harbour. Otherwise, off the site and depositing nothing, it runs at once. Titles and names come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        article_id: uuid.optional(),
        title: z.string().min(1).max(1_000).optional(),
        subtitle: z.string().max(1_000).nullable().optional(),
        abstract: z.string().max(20_000).nullable().optional(),
        access: z.enum(["open", "paywall"]).optional(),
        published_date: day.nullable().optional(),
        issue: z.strictObject({ volume: z.number().int().min(1).max(999), number: z.number().int().min(1).max(99) }).nullable().optional(),
        section: z.string().max(200).nullable().optional(),
        reviewed_title: z.string().max(1_000).nullable().optional(),
        reviewed_authors: z.string().max(1_000).nullable().optional(),
        reviewed_publisher: z.string().max(500).nullable().optional(),
        reviewed_year: z.number().int().min(1000).max(2100).nullable().optional(),
        reviewed_isbn: z.string().max(40).nullable().optional(),
        authors: z
          .array(z.union([z.strictObject({ author_id: uuid }), z.strictObject({ new_name: z.string().min(2).max(200), affiliation: z.string().max(200).optional() })]))
          .max(30)
          .optional(),
        first_page: z.number().int().min(1).nullable().optional(),
        last_page: z.number().int().min(1).nullable().optional(),
        reference_id: uuid.optional(),
        reference_kind: z.enum(CITATION_KINDS).optional(),
        deposit_doi: z.literal(true).optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      // 🛑 SET HERE, NEVER BY THE AGENT: whether the article is on the site,
      // dated onto it or deposited, which keeps the call to Harbour
      // (lib/mcp-tools/journal.ts `ARTICLE_LIVE_FLAG`).
      const flagged = args as Record<string, unknown>;
      delete flagged[ARTICLE_LIVE_FLAG];
      const { articleChangeHeld } = await import("./agent-journal-changes.js");
      if (await articleChangeHeld(flagged)) flagged[ARTICLE_LIVE_FLAG] = true;
      // A dry run of a page or reference correction answers it before and after.
      const { assertArticleChange, onlyPages, onlyReference } = await import("./agent-journal-changes.js");
      const preview = onlyReference(flagged)
        ? async () => {
            const { row, reference } = await assertArticleChange(actor, flagged);
            return { id: row!.id, changes: [{ field: "reference_kind", from: reference!.before.kind, to: reference!.after }] };
          }
        : onlyPages(flagged)
        ? async () => {
            const { row, pages } = await assertArticleChange(actor, flagged);
            return { id: row!.id, changes: ([["first_page", "firstPage"], ["last_page", "lastPage"]] as const).filter(([, k]) => pages!.before[k] !== pages!.after[k]).map(([field, k]) => ({ field, from: pages!.before[k], to: pages!.after[k] })) };
          }
        : undefined;
      return screened(caller, "change_article", args, async () => {
        const { changeArticleForKey } = await import("./agent-journal-changes.js");
        const done = await changeArticleForKey(actor, flagged, flagged[ARTICLE_LIVE_FLAG] === true);
        if (done.created) {
          const { noteKeyCreated } = await import("./api-key-guard.js");
          await noteKeyCreated(caller.key.id, mcpToolRequest("change_article", args).path, done.id);
        }
        return {
          [done.created ? "added" : "updated"]: true,
          id: done.id,
          title: untrusted(done.title),
          fields: done.changed,
          doi_deposit_queued: done.deposited,
          ...(done.note ? { note: done.note } : {}),
          harbour_link: `${baseUrl()}/admin/journal/${done.id}`,
        };
      }, preview);
    },
  );

  server.registerTool(
    "bulk_update_articles",
    {
      description: `Change many journal articles at once, as the Journal list's bulk actions: article_ids (from journal_articles, at most 50) and what to set on every one: issue (volume and number, or null to take them out of theirs), access (open or paywall), section (its name, or null) and published_date (YYYY-MM-DD; on the site from that day; null takes them off). Nothing is deposited with Crossref, as the list never does. An article dated onto the site with no PDF or full text is refused. Otherwise, all off the site, it runs at once.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        article_ids: z.array(uuid).min(1).max(50),
        issue: z.strictObject({ volume: z.number().int().min(1).max(999), number: z.number().int().min(1).max(99) }).nullable().optional(),
        access: z.enum(["open", "paywall"]).optional(),
        section: z.string().max(200).nullable().optional(),
        published_date: day.nullable().optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      // 🛑 SET HERE, NEVER BY THE AGENT (lib/mcp-tools/journal.ts
      // `ARTICLES_LIVE_FLAG`).
      const flagged = args as Record<string, unknown>;
      delete flagged[ARTICLES_LIVE_FLAG];
      const { bulkArticlesHeld } = await import("./agent-journal-articles.js");
      if (await bulkArticlesHeld(flagged)) flagged[ARTICLES_LIVE_FLAG] = true;
      return screened(caller, "bulk_update_articles", args, async () => {
        const { bulkUpdateArticlesForKey } = await import("./agent-journal-articles.js");
        const done = await bulkUpdateArticlesForKey(actor, flagged, flagged[ARTICLES_LIVE_FLAG] === true);
        return { updated: done.updated, ids: done.ids, already_so: done.unchanged, harbour_link: `${baseUrl()}/admin/journal` };
      });
    },
  );

  server.registerTool(
    "delete_articles",
    {
      description: `Delete journal articles, by article_ids (from journal_articles, at most 50), as the Journal list's Delete: each article with its PDF and files, earlier versions, citations and readership counts, for good. Its authors and issue stay. A DOI Crossref has registered is never withdrawn: it then leads to a page that is not there.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { article_ids: z.array(uuid).min(1).max(50), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_articles", args, async () => {
        const { deleteArticlesForKey } = await import("./agent-journal-articles.js");
        const done = await deleteArticlesForKey(actor, args);
        return { deleted: done.deleted, ids: done.ids, harbour_link: `${baseUrl()}/admin/journal` };
      }),
  );

  server.registerTool(
    "change_issue",
    {
      description: `Change a journal issue, as the Issues screen and the issue's page do. action create: a new issue (no issue_id) with volume, number, and optionally title and published_date (YYYY-MM-DD; on the site from that day). action edit, by issue_id: only what is given of volume, number, title, editors (plain text, no links) and published_date (null takes it off the site; its articles keep their own dates); saving deposits the issue's own DOI with Crossref again when it has one and a date. The day submissions close is set_submissions_close. action reorder, by issue_id: article_ids, every article in the issue in the order it should read, each section kept together. action delete, by issue_id: the issue goes for good and its articles stay, in no issue; an issue with calls for contributions still to go is refused. A volume and number another issue has is refused. Allowing it runs it: read the outcome with held_requests. Titles come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        issue_id: uuid.optional(),
        action: z.enum(ISSUE_ACTIONS),
        volume: z.number().int().min(1).max(999).optional(),
        number: z.number().int().min(1).max(99).optional(),
        title: z.string().max(1_000).optional(),
        editors: z.string().max(1_000).optional(),
        published_date: day.nullable().optional(),
        article_ids: z.array(uuid).max(200).optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      // 🛑 SET HERE, NEVER BY THE AGENT: whether the issue is live, which
      // keeps the call to Harbour (lib/mcp-tools/journal.ts `ISSUE_LIVE_FLAG`).
      const flagged = args as Record<string, unknown>;
      delete flagged[ISSUE_LIVE_FLAG];
      const { issueChangeHeld } = await import("./agent-journal-issues.js");
      if (await issueChangeHeld(flagged)) flagged[ISSUE_LIVE_FLAG] = true;
      return screened(
        caller,
        "change_issue",
        args,
        async () => {
          const { changeIssueForKey } = await import("./agent-journal-issues.js");
          const done = await changeIssueForKey(actor, flagged, flagged[ISSUE_LIVE_FLAG] === true || flagged.action === "delete");
          return { [done.action === "create" ? "added" : done.action === "delete" ? "deleted" : "changed"]: true, id: done.id, issue: done.issue, doi_deposit_queued: done.deposited, harbour_link: done.action === "delete" ? `${baseUrl()}/admin/journal` : `${baseUrl()}/admin/journal/issues/${done.id}` };
        },
        async () => {
          const { assertIssueChange } = await import("./agent-journal-issues.js");
          const plan = await assertIssueChange(actor, flagged);
          return { action: plan.action, ...(plan.action === "create" ? {} : { id: plan.row.id }) };
        },
      );
    },
  );

  server.registerTool(
    "issue_calls",
    {
      description: `Change a journal issue's calls for contributions, by issue_id, as the issue's Emails tab does: each is an email asking for contributions, in the journal's own words, sent on its day to a saved view's members who get journal emails. action add: offset_days before submissions close (${CALL_OFFSETS.map((o) => o.days).join(", ")}), template call or reminder (call if none), and audience, a key from journal_issues' call_audiences (the journal's default if none); never a view that narrows nothing. action change: a call not yet sent, by call_id (journal_issues' calls), to a new send_date (YYYY-MM-DD, no later than submissions close) or template. action remove: a call not yet sent, by call_id. The issue needs its submissions deadline first (set_submissions_close).`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        issue_id: uuid,
        action: z.enum(ISSUE_CALL_ACTIONS),
        offset_days: z.number().int().optional(),
        template: z.enum(["call", "reminder"]).optional(),
        audience: z.string().max(80).optional(),
        call_id: uuid.optional(),
        send_date: day.optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "issue_calls", args, async () => {
        const { changeIssueCallsForKey } = await import("./agent-journal-issues.js");
        const done = await changeIssueCallsForKey(actor, args);
        return { changed: true, id: done.issue_id, kind: done.action, call: { id: done.call_id }, harbour_link: `${baseUrl()}/admin/journal/issues/${done.issue_id}?tab=emails` };
      }),
  );

  server.registerTool(
    "merge_authors",
    {
      description: `Merge a journal author into another, or delete one, as the author's page does, by author_id (from journal_authors). action merge, with into_author_id: the first author goes, every article they are on names the second in their place, the second takes their affiliation and ORCID iD where it has none, and an import naming the first (or their earlier names) files under the second from then on. keep_printed_names true, for a name change rather than a correction: each moved article keeps the name it was printed under on its byline and in Crossref, and the second author's page lists it as a name they also published under; leave it out for a misspelling or a garbled name. action delete: an author on no article; one with articles is merged. Neither can be undone. Names come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { author_id: uuid, action: z.enum(AUTHOR_ACTIONS), into_author_id: uuid.optional(), keep_printed_names: z.boolean().optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "merge_authors", args, async () => {
        const { mergeAuthorsForKey } = await import("./agent-journal-authors.js");
        const done = await mergeAuthorsForKey(actor, args);
        return {
          [done.action === "merge" ? "merged" : "deleted"]: true,
          author_id: done.author_id,
          into_author_id: done.into_author_id,
          articles_moved: done.moved,
          harbour_link: `${baseUrl()}/admin/journal/authors${done.into_author_id ? `/${done.into_author_id}` : ""}`,
        };
      }),
  );

  server.registerTool(
    "journal_settings",
    {
      description:
        "Configure journal, read only: the access a new article starts with (open or paywall), the single-article and single-issue prices in pence (null when not set), and what a new issue's calls for contributions start as: each call's days before submissions close and its kind (call or reminder), the time they go out (London) and their audience. Changes are made in Harbour on the Journal settings screen (harbour_link), signed in.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "journal_settings", args, async () => {
        // The screen's own gates for reading: the call defaults are Journal at
        // View (/api/journal/call-defaults); the access and prices are public,
        // as the paywall shows them.
        assertSection(actor, "journal", "read");
        const { getDefaultArticleAccess, getJournalPrices, journalCallDefaults } = await import("./settings.js");
        const prices = await getJournalPrices().catch(() => null);
        const calls = await journalCallDefaults();
        return {
          access: await getDefaultArticleAccess(),
          article_price_pennies: prices?.articlePricePennies ?? null,
          issue_price_pennies: prices?.issuePricePennies ?? null,
          new_issue_calls: {
            send_at_time: calls.sendAtTime,
            audience: calls.audienceKey || "Active members",
            calls: calls.calls.map((c) => ({ days_before_close: c.offsetDays, kind: c.template })),
          },
          harbour_link: `${baseUrl()}/admin/journal/settings`,
        };
      }),
  );

  server.registerTool(
    "upload_journal_pdf",
    {
      description: `Start what a journal screen starts from a PDF. as new_article: an article added to an issue (issue_id from journal_issues, section_id if wanted). as article: a new PDF for an article (article_id). as issue: a whole issue to publish. as article_pdf_only: replaces an article's PDF (article_id, with reason) and leaves its web text, references and DOI alone; it runs at once, keeps the previous PDF, has Undo, and answers to_check, what to look at in the file. For the others Harbour reads the PDF; a person then checks what was read and publishes it in Harbour (harbour_link; publishing deposits DOIs at Crossref), so pass the link on. One build runs at a time. The PDF: upload_id, after upload_link with for new_article_pdf, article_pdf or issue_pdf, or content_base64 with content_type application/pdf; with file_name. ${INLINE_NOTE} A build has no undo: it is taken back only by discarding it, which deletes what was read, so that is done in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        as: z.enum(PDF_UPLOADS),
        issue_id: uuid.optional(),
        article_id: uuid.optional(),
        section_id: uuid.optional(),
        reason: z.string().min(1).max(500).optional(),
        upload_id: uuid.optional(),
        content_base64: z.string().min(1).max(INLINE_BASE64_MAX).optional(),
        content_type: z.string().max(100).optional(),
        file_name: z.string().min(1).max(200),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "upload_journal_pdf", args, async () => {
        const { uploadJournalPdf } = await import("./agent-uploads.js");
        return uploadJournalPdf(actor, caller.key.id, args);
      }, async () => {
        const { journalPdfCheck } = await import("./agent-uploads.js");
        return journalPdfCheck(actor, caller.key.id, args);
      }),
  );
}

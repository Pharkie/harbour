import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { classifyKeyRequest, normaliseKeyPath } from "../../src/lib/api-key-limits.js";
import { MCP_TOOL_ROUTES, mcpToolRequest, type McpToolName } from "../../src/lib/mcp-tools.js";

// 🛑 EVERY MCP TOOL THAT CAN ANSWER WITH PEOPLE IS MARKED. A tool that
// reaches a service function selecting a person's email, name, address or
// phone must have its route marked in lib/api-key-routes.ts as a people read
// (`person(...)` or `peopleListed`) or held. Otherwise an API key can read
// people without the read cap counting them.
//
// The walk: every function in src/services/ whose body names one of the
// columns below is a people function, and so is every function that calls
// one, across files, to a fixed point. A tool that calls a people function
// must then be marked. One that only uses it for a staff member's own name, a
// count, or a change it does not send back is listed in NOT_PEOPLE_TOOLS with
// why. Keys reach no REST route (src/middleware.ts), so routes are not walked.

const ROOT = resolve(__dirname, "../..");
const SERVICES = join(ROOT, "src/services");
/** The MCP server (services/mcp.ts) and its tools by area (services/mcp-*.ts). */
const MCP_FILE = /\/mcp(-[a-z]+)?\.ts$/;

/** A person's email, name, address or phone, as the schema names the columns
 *  in Drizzle and in raw SQL. */
const COLUMNS = "email|workEmail|phone|fullName|firstName|lastName|legalName|address|addressLine2|postcode|town";
const SNAKE = /\b(full_name|first_name|last_name|legal_name|work_email|address_line2|house_name_or_number|guest_email|guest_name|attendee_email|donor_email)\b/;
const NAMED =
  /\b(guestEmail|guestName|attendeeEmail|attendeeName|donorName|donorEmail|houseNameOrNumber|workEmail|declarant\w*|supervisor(Name|Email|Phone)\w*|reviewerName)\b/;

/** People held outside the members table: a suppressed address, a guest
 *  speaker, a guest proposer. */
const OTHER_TABLES = /\b(emailSuppressions\.email|eventPeople\.name)\b/;

/** MCP tools that reach a people function and return no one's details. */
const NOT_PEOPLE_TOOLS: Record<string, string> = {
  create_event_draft: "answers with the new event's id only; the event's editor read (organisers, speakers) is not sent back",
  update_event_draft: "answers with the event's id and title only",
  create_page_draft: "answers with the new page's id and address only; the staff member's own name is for the trail",
  update_page_draft: "answers with the page's id and address only",
  website_files: "the bin names the staff member who deleted each file, as the Files screen does; no member's record is read",
  create_campaign_draft: "answers with the draft's id, and the audiences by name (saved views, events) and size: no one's details",
  update_campaign_draft: "answers with the draft's id, and its audience by name and size: no one's details",
  change_campaign_block: "answers with the draft's id and the part changed; the draft is saved as update_campaign_draft saves it",
  add_campaign_image: "answers with the draft's id only; the draft is saved as update_campaign_draft saves it",
  upload_event_file: "answers with the event's id and the file only; the editor read is not sent back",
  create_venue: "answers with the new venue's id only",
  duplicate_event: "answers with the copy's id and title only; the editor read it copies (organisers, speakers) is not sent back",
  mark_attendance: "answers with counts and the places' ids only; the attendee list is read to check each place is on the event",
  remove_from_waiting_list: "answers with the entry's id, and on a dry run its dates; the list is read to find it",
  triage_proposal: "answers with the proposal's id and decision, and whether a member has its address or the proposer is speaking; nobody named",
  event_reminders: "answers with the event's and the reminder's ids and the change only; the audience is counted on the owner's card, nobody named",
  proposal_form: "answers with the form's questions; the proposals are counted, nobody named",
  email_settings: "answers with the sender's name and address, the send delay and a count of contacts waiting to be archived in Mailchimp: no member named",
  email_audiences: "answers with the audiences by name (saved views, events) and size: no one's details",
  list_campaigns: "answers with each campaign's subject, audience name and figures; the staff member who sent it is the only name",
  get_campaign: "drops the recipient rows getCampaign reads (who it went to is campaign_recipients, which counts them); the sender is staff",
  count_people: "answers with a number only: how many people the filter matches, nobody named",
  journal_issues: "answers with an issue's calls (email, day, audience by name, reach as a count) and the audiences by name: the staff member a call sends as is not sent back",
  bulk_update_articles: "answers with counts and the articles' ids only, nobody named",
  change_issue: "answers with the issue's id and number only; the members' names are read to tell the owner's card which editors the save links, and the key is told nothing of them",
  publish_event: "answers with the event's id, title and that it is published; the people it schedules reminders for are not sent back",
  change_live_event: "answers with the event's id, title and the fields changed; the speakers and organisers read to check the change are not sent back",
  rename_journal_author: "answers with the author's name the key sent and their articles' titles; the members linked to authors are not sent back",
  set_submissions_close: "answers with the issue and the new day; whom its calls reach is not sent back",
  appoint_to_committee: "answers with the appointment's id only",
  committee_posts: "answers with the post's id and title only; its holders are not sent back",
  change_live_page: "answers with the page's id, address and the fields changed only",
  change_named_page: "answers with the page's id, address and the fields changed only",
  journal_authors: "an author as the byline publishes them: the member behind an author is stripped for a key (services/journal-authors.ts, viaApiKey)",
};

/** The PII test for one service file: its own aliases of the members table
 *  (`alias(members, "x")`) count as the table. */
function piiFor(source: string): (text: string) => boolean {
  const aliases = ["members", "m", "guest", ...[...source.matchAll(/(\w+) = alias\(members\b/g)].map((x) => x[1]!)];
  const columns = new RegExp(`\\b(${aliases.join("|")})\\.(${COLUMNS})\\b`);
  const whole = new RegExp(`select\\(\\)\\s*\\.from\\((${aliases.join("|")})\\)`);
  return (text) => columns.test(text) || whole.test(text) || SNAKE.test(text) || NAMED.test(text) || OTHER_TABLES.test(text);
}

/** Service functions that read people's details and give none of them back
 *  to their caller: not followed. The function, and why. */
const QUIET: Record<string, string> = {
  actorLabel: "the acting staff member's own name, for the audit trail",
  resolveActor: "the acting staff member's own name, for the audit trail",
  noticeAuditEntry: "emails the superadmins about a staff-level change, naming the staff involved; returns nothing",
  start: "starts the job workers; returns nothing",
  labelFor: "the acting staff member's own name, for an issue build's log",
  scheduledSendRefused: "alerts the scheduler and key owners and audits; returns nothing",
  notSuppressed: "a WHERE clause, not a read",
  syncIssueEditors: "matches an issue's editors to records; returns nothing",
  readMemberWebsiteChecks: "imports link checks; returns a count",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

type Fn = { file: string; name: string; text: string; calls: Set<string> };

/** Every top-level function and arrow const in a file, with the names it calls. */
function functionsOf(file: string): Fn[] {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const fns: Fn[] = [];
  const callsIn = (node: ts.Node): Set<string> => {
    const calls = new Set<string>();
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const e = n.expression;
        if (ts.isIdentifier(e)) calls.add(e.text);
        else if (ts.isPropertyAccessExpression(e)) calls.add(e.name.text);
      }
      if (ts.isIdentifier(n)) calls.add(n.text); // passed as a value: `.map(toRow)`
      ts.forEachChild(n, visit);
    };
    visit(node);
    return calls;
  };
  for (const st of src.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) fns.push({ file, name: st.name.text, text: st.getText(src), calls: callsIn(st.body) });
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) fns.push({ file, name: d.name.text, text: d.getText(src), calls: callsIn(d.initializer) });
      }
    }
  }
  return fns;
}

/** The names of service functions that select people, directly or through
 *  another. Keyed by name: services export distinct names, and a clash only
 *  marks more. */
function peopleFunctions(): Set<string> {
  return peopleGraph().marked;
}

let graph: { marked: Set<string>; fns: Fn[] } | null = null;
function peopleGraph(): { marked: Set<string>; fns: Fn[] } {
  if (graph) return graph;
  // The MCP server's own plumbing is not a service: its tools are checked
  // one by one below, by the service functions each calls.
  const fns = walk(SERVICES)
    .filter((f) => !MCP_FILE.test(f))
    .flatMap(functionsOf);
  const pii = new Map<string, (text: string) => boolean>();
  const isPii = (f: Fn) => {
    if (!pii.has(f.file)) pii.set(f.file, piiFor(readFileSync(f.file, "utf8")));
    return pii.get(f.file)!(f.text);
  };
  const marked = new Set(fns.filter((f) => !QUIET[f.name] && isPii(f)).map((f) => f.name));
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of fns) {
      if (marked.has(f.name) || QUIET[f.name]) continue;
      if ([...f.calls].some((c) => c !== f.name && marked.has(c))) {
        marked.add(f.name);
        grew = true;
      }
    }
  }
  graph = { marked, fns };
  return graph;
}

describe("MCP tools that reach people", () => {
  const people = peopleFunctions();

  it("finds the people functions it is meant to (the walk is not empty)", () => {
    for (const fn of ["lookupPeople", "getMemberForAdmin", "listAttendees", "listProposals", "exportCateringList"]) expect(people, fn).toContain(fn);
  });

  it("marks every MCP tool that reaches one as a people read or a hold", () => {
    // Each `server.registerTool("name", ...)` in services/mcp.ts and its
    // areas' services/mcp-*.ts, and the names its body uses.
    const tools = new Map<string, Set<string>>();
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "registerTool") {
        const [name] = n.arguments;
        if (name && ts.isStringLiteral(name)) {
          const used = new Set<string>();
          const walkIds = (m: ts.Node) => {
            if (ts.isIdentifier(m)) used.add(m.text);
            ts.forEachChild(m, walkIds);
          };
          walkIds(n);
          tools.set(name.text, used);
        }
      }
      ts.forEachChild(n, visit);
    };
    for (const file of walk(SERVICES).filter((f) => MCP_FILE.test(f))) visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
    expect([...tools.keys()].sort()).toEqual(Object.keys(MCP_TOOL_ROUTES).sort());
    const unmarked: string[] = [];
    for (const [name, used] of tools) {
      const reached = [...used].filter((c) => people.has(c));
      if (reached.length === 0 || NOT_PEOPLE_TOOLS[name]) continue;
      const req = mcpToolRequest(name as McpToolName, { person_id: "00000000-0000-4000-8000-000000000000" });
      const c = classifyKeyRequest(req.method, normaliseKeyPath(req.path) ?? req.path, {});
      if (c.refused || c.alone || c.peopleListed || c.personRead) continue;
      unmarked.push(`${name} (${reached.join(", ")})`);
    }
    expect(unmarked, "mark these tools' routes in lib/api-key-routes.ts, or list them in NOT_PEOPLE_TOOLS with why").toEqual([]);
  });
});

// What each optional module (src/lib/modules.ts) shows at its gate points,
// read from the real code: the admin nav, the addresses middleware answers
// 404, the jobs registered, the MCP tools listed and the reports that open.
// modules-off.test.ts and modules-sea.test.ts read it under each config.

/** One real address of each module, page and API alike. */
export const MODULE_ADDRESSES = {
  journal: ["/journal", "/journal/some-article", "/journal/issues/37-2", "/oai", "/api/journal/issues", "/api/archive-checker/queue", "/api/exports/journal-archive", "/admin/journal", "/admin/journal/authors", "/admin/reports/journal-readership"],
  ukcp: ["/account/accreditation", "/api/accreditation/x", "/confirm-supervision/abc", "/api/members/abc/renewals", "/admin/renewals", "/admin/people/abc/renewals", "/admin/reports/cpd", "/admin/reports/ukcp-register"],
  circular: ["/hermeneutic-circular", "/api/reports/postal-list"],
} as const;

/** Addresses no module owns: on whatever the config says. */
export const CORE_ADDRESSES = ["/", "/events", "/membership", "/api/members/abc", "/admin", "/admin/people/abc", "/admin/reports", "/admin/reports/sales", "/journalism"];

export const JOURNAL_QUEUES = ["doi-deposit", "doi-status-check", "journal-archive-build", "journal-call"];
export const UKCP_TOOLS = ["ukcp_renewals_waiting", "ukcp_renewal", "approve_ukcp_renewals", "review_ukcp_renewal", "ukcp_renewal_items", "set_ukcp_registration"];

export async function probeModules() {
  const { SITE_MODULES, moduleOffPath } = await import("../../src/lib/modules.js");
  const { navItems } = await import("../../src/admin/data.js");
  const { registerJobs } = await import("../../src/services/jobs.js");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { registerAllTools } = await import("../../src/services/mcp.js");
  const { JOURNAL_TOOLS } = await import("../../src/lib/mcp-tools/journal.js");
  const { REPORTS, EXTERNAL_REPORTS, POSTAL_LIST, canOpenReport } = await import("../../src/lib/reports.js");

  // The jobs, registered against a stand-in that records each queue.
  const worked: string[] = [];
  const created: string[] = [];
  const noop = async () => undefined;
  await registerJobs({
    createQueue: async (name: string) => void created.push(name),
    work: async (name: string) => void worked.push(name),
    updateQueue: noop,
    deleteQueue: noop,
    schedule: noop,
    unschedule: noop,
  } as never);

  const server = new McpServer({ name: "harbour", version: "1.0.0" });
  registerAllTools(server, { actor: { id: "x", role: "superadmin", roles: ["superadmin"] }, key: { id: "k", name: "Claude", memberId: "x", ownerName: "X" } } as never);
  const tools = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);

  const readership = EXTERNAL_REPORTS.find((r) => r.key === "journal-readership")!;
  return {
    ukcp: await probeUkcp(),
    journal: await probeJournal(),
    circular: await probeCircular(),
    modules: SITE_MODULES,
    off: (path: string) => moduleOffPath(path),
    nav: navItems("superadmin"),
    created,
    worked,
    tools,
    journalTools: Object.keys(JOURNAL_TOOLS),
    reports: {
      cpd: canOpenReport("superadmin", REPORTS.cpd),
      ukcpRegister: canOpenReport("superadmin", REPORTS["ukcp-register"]),
      journalReadership: canOpenReport("superadmin", readership),
      postalList: canOpenReport("superadmin", POSTAL_LIST),
      sales: canOpenReport("superadmin", REPORTS.sales),
    },
  };
}

/**
 * The UKCP module's parts beyond addresses, jobs, tools and reports (phase 4b),
 * each true where the part is there: the capabilities, the record's and the
 * list's fields, the Registration officer role, an API key's permissions, the
 * access matrix, Registered with's "through the Society", and the UKCP system
 * emails. People at Edit is whole either way.
 */
export async function probeUkcp() {
  const { can, roleCan, OFFERED_STAFF_ROLES } = await import("../../src/lib/capabilities.js");
  const { memberFieldVisible } = await import("../../src/lib/member-admin.js");
  const { listFieldVisible } = await import("../../src/lib/people-list.js");
  const { KEY_CAPABILITIES } = await import("../../src/lib/api-key-grants.js");
  const { accessMatrix } = await import("../../src/lib/access-matrix.js");
  const { registersColumns, registersShown, throughSociety } = await import("../../src/lib/member-options.js");
  const { listSystemEmails } = await import("../../src/services/system-emails.js");
  const superadmin = { id: "x", role: "superadmin", roles: ["superadmin"] } as const;
  const matrix = accessMatrix();
  const keys = [...matrix.people.rows, ...matrix.sections.rows, ...matrix.reports.rows].map((r) => r.key);
  return {
    ukcpStatus: can(superadmin, "person.ukcp-status", "edit"),
    ukcpFile: can(superadmin, "person.ukcp-file", "edit"),
    recordField: memberFieldVisible(superadmin, "ukcpRegistered") || memberFieldVisible(superadmin, "ukcpFirstRegistered"),
    listField: listFieldVisible(superadmin, "ukcpRegistered"),
    officerRole: OFFERED_STAFF_ROLES.includes("registration_officer"),
    keyPermission: KEY_CAPABILITIES.includes("person.ukcp-file"),
    matrixRows: keys.some((k) => k.startsWith("person.ukcp") || k === "cpd" || k === "ukcp-register"),
    throughSociety: throughSociety(true),
    registersShown: registersShown([], { ukcpRegistered: true }).some((r) => r.viaSea),
    registersSaved: registersColumns([], true).registeredWith.some((r) => r.body === "UKCP"),
    systemEmails: listSystemEmails(superadmin as never).some((e) => e.category === "ukcp"),
    peopleWrite: roleCan("registration_admin", "people", "write") && roleCan("superadmin", "people", "write"),
  };
}

/**
 * The journal's parts beyond addresses, jobs, tools and reports (phase 4c),
 * each true where the part is there: the Journal permission and its role, an
 * API key's Journal permission, the access matrix, the site's sections, the
 * nav and the sitemap, the email category, the contact topic, the system
 * emails, the membership emails' lines, the Sales summary and the agent
 * guide. A purchase is modules-off.test.ts's: with the journal on it reads
 * the database.
 */
export async function probeJournal() {
  const { can, OFFERED_STAFF_ROLES } =
    await import("../../src/lib/capabilities.js");
  const { KEY_CAPABILITIES } = await import("../../src/lib/api-key-grants.js");
  const { accessMatrix } = await import("../../src/lib/access-matrix.js");
  const { APP_SECTION_KEYS_HERE, pathIsOffline } =
    await import("../../src/lib/site-sections.js");
  const { CAMPAIGN_CATEGORIES, MEMBER_EMAIL_CATEGORIES } =
    await import("../../src/lib/email-prefs.js");
  const { CONTACT_TOPICS } = await import("../../src/lib/contact-topics.js");
  const { listSystemEmails } =
    await import("../../src/services/system-emails.js");
  const { MEMBERSHIP_CALLOUT, MEMBERSHIP_HIGHLIGHTS } =
    await import("../../src/lib/system-email-templates.js");
  const { REPORTS } = await import("../../src/lib/reports.js");
  const { GUIDE_SECTIONS, guideForHere, guideSection } =
    await import("../../src/services/mcp.js");
  const { default: agentsGuide } = await import("../../docs/agents.md?raw");
  const superadmin = {
    id: "x",
    role: "superadmin",
    roles: ["superadmin"],
  } as const;
  const matrix = accessMatrix();
  const tools = guideForHere(
    guideSection(agentsGuide, GUIDE_SECTIONS.tools.heading)!,
  );
  return {
    capability: can(superadmin, "journal", "read"),
    adminRole: OFFERED_STAFF_ROLES.includes("journal_admin"),
    keyPermission: KEY_CAPABILITIES.includes("journal"),
    matrixRow: matrix.sections.rows.some((r) => r.key === "journal"),
    section: APP_SECTION_KEYS_HERE.includes("journal"),
    navAndSitemap:
      !pathIsOffline("/journal", []) &&
      !pathIsOffline("journal/issues/37-2", []),
    emailCategory:
      CAMPAIGN_CATEGORIES.some((c) => c.key === "journal") &&
      MEMBER_EMAIL_CATEGORIES.some((c) => c.key === "journal"),
    contactTopic: CONTACT_TOPICS.some((t) => t.recipient === "journal"),
    systemEmails: listSystemEmails(superadmin as never).some(
      (e) => e.category === "journal",
    ),
    membershipEmails:
      MEMBERSHIP_CALLOUT.includes("the journal") &&
      MEMBERSHIP_HIGHLIGHTS.items.some((i) => i.lead === "The journal."),
    salesSummary: REPORTS.sales.summary.includes("journal"),
    guide:
      tools.includes("### Journal") && tools.includes("`journal_articles`"),
  };
}

/** The newsletter's parts (phase 4c), each true where the part is there: its
 *  postal list permission and editor, its address in the nav and sitemap, and
 *  its line in the membership emails. Its name is the config's. */
export async function probeCircular() {
  const { can, OFFERED_STAFF_ROLES, ROLE_LABELS } =
    await import("../../src/lib/capabilities.js");
  const { KEY_CAPABILITIES } = await import("../../src/lib/api-key-grants.js");
  const { pathIsOffline } = await import("../../src/lib/site-sections.js");
  const { MEMBERSHIP_HIGHLIGHTS } =
    await import("../../src/lib/system-email-templates.js");
  const { NEWSLETTER } = await import("../../src/lib/modules.js");
  const superadmin = {
    id: "x",
    role: "superadmin",
    roles: ["superadmin"],
  } as const;
  return {
    postalList: can(superadmin, "reports.postal-list", "read"),
    editorRole: OFFERED_STAFF_ROLES.includes("circular_editor"),
    keyPermission: KEY_CAPABILITIES.includes("reports.postal-list"),
    navAndSitemap: !pathIsOffline(NEWSLETTER.path, []),
    membershipEmails: MEMBERSHIP_HIGHLIGHTS.items.some(
      (i) => i.lead === `The ${NEWSLETTER.name}.`,
    ),
    name: ROLE_LABELS.circular_editor === `${NEWSLETTER.name} editor`,
  };
}

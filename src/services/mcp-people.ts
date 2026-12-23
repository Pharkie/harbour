import { randomUUID } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { keyHides } from "../lib/api-key-grants.js";
import { ACCESS_OPTIONS } from "../lib/directory-fields.js";
import { MEMBER_EMAIL_CATEGORIES } from "../lib/email-prefs.js";
import { EMAIL_SENDERS } from "../lib/email-senders.js";
import { ANOTHER_REGISTER, BODY_NAME_MAX, MEMBERSHIP_BODIES, OTHER_MEMBERSHIP, REGISTER_NUMBER_MAX, REGISTERS, CLIENT_TYPE_OPTIONS, SETTING_OPTIONS, WORK_TYPE_OPTIONS } from "../lib/member-options.js";
import { MAX_WORK_LOCATIONS } from "../lib/work-locations.js";
import { FILING_BUCKETS } from "../lib/filing.js";
import { FREE_YEAR_STAGE_LABEL } from "../lib/free-year.js";
import { ALL_MEMBER_STATUSES } from "../lib/member-status.js";
import { londonDayKey } from "../lib/format.js";
import { WELCOME_STATES } from "../lib/welcome-reminders.js";
import { ATTENDED_KINDS, ATTENDED_WITHIN, NO, UKCP_STATUSES, YES } from "../lib/people-filter.js";
import { NATION_BUCKETS } from "../lib/placed-country.js";
import { baseUrl } from "../lib/env.js";
import { can } from "../lib/capabilities.js";
import { ARRIVAL_ROUTES } from "../lib/erasure.js";
import { CONTACT_ARGS, contactUpdateOf, mcpToolRequest } from "../lib/mcp-tools.js";
import { PERSON_ARGS, personUpdateOf, PUBLIC_ADDRESS_FLAG } from "../lib/mcp-tools/people.js";
import type { SavedViewFilter } from "../db/schema/saved-views.js";
import { assertCan, ServiceError } from "./authz.js";
import { changesOf, contactOf, countPeople, day, EVENT_TITLE_NOTE, pick, READ_ONLY, screened, UNTRUSTED, untrusted, UNTRUSTED_NOTE, uuid, WRITE_ARGS, type McpCaller, INLINE_BASE64_MAX, INLINE_NOTE } from "./mcp-shared.js";
import { ORG_SHORT_NAME } from "../lib/org.js";
import { PHOTO_KINDS } from "./agent-uploads.js";
import { BIN_DAYS } from "./site-file-bin.js";
import { MAX_PHOTO_BYTES } from "./members-photo.js";
import { moduleOn } from "../lib/modules.js";

// THE MCP ENDPOINT'S PEOPLE TOOLS (services/mcp.ts): finding a person, their
// record, bookings and history, their contact details and directory listing,
// a CSV of named people, and logging an erasure request.
// Phase 1's reads: a count by any People filter, the saved views, possible
// duplicates, the open erasure requests, one person's data export, and the
// payments, staff notes and email preferences sections of `get_person`.
// Phase 2's ordinary writes: adding a person, their name, legal name,
// pronouns and access needs, a staff note, and saving or deleting a view.
// Phase 3a's writes: merging and archiving, and, one person each, their
// membership's status and dates, their listing, opting them out of email and
// a note to them.

/** The People filter's list dimensions (lib/people-filter.ts `StoredPeopleFilter`):
 *  UKCP status only where the UKCP module is on (lib/modules.ts). */
const LIST_FILTERS = (["statuses", "categories", "tiers", "renewal", "directory", "countries", "nations", "filing", "approval", "spokeAt", "donated", "committee", "newsletter", "attended", "ukcp", "welcome"] as const).filter((k) => k !== "ukcp" || moduleOn("ukcp"));

/** The values each closed People filter dimension takes, as a saved view
 *  stores them. A value outside them is refused, naming these (a stored one
 *  would match nobody). countries, spokeAt and donated are open: a country, an
 *  event id, a year. tiers are checked against the tiers themselves. */
const FILTER_VALUES: Record<string, readonly string[]> = {
  statuses: ALL_MEMBER_STATUSES,
  categories: ["member", "event_attendee", "non_member"],
  renewal: ["Auto", "Manual"],
  directory: ["Opted in", "Not opted in"],
  nations: NATION_BUCKETS,
  filing: FILING_BUCKETS,
  approval: Object.keys(FREE_YEAR_STAGE_LABEL),
  committee: [YES, NO],
  newsletter: [YES, NO],
  attended: ATTENDED_KINDS,
  welcome: WELCOME_STATES,
  ...(moduleOn("ukcp") ? { ukcp: UKCP_STATUSES } : {}),
};

/** The filter's keys and values, for the descriptions of the tools that take one. */
const FILTER_SHAPE = `each key a list of values: ${Object.entries(FILTER_VALUES)
  .map(([k, vs]) => `${k} (${vs.join(", ")})`)
  .join("; ")}; tiers (a tier's name, slug or id: membership_tiers); countries (country names); spokeAt (event ids); donated (years, as "2025"); attendedWithin, one value (${ATTENDED_WITHIN.filter(Boolean).join(", ")}, or "" for ever); and place, a UK postcode or place, which means the people the People map shows near it, for a role that reads contact details. Values match whatever their case`;

const PERSON_SECTIONS = ["payments", "staff_notes", "email_preferences", "listing"] as const;
type PersonSection = (typeof PERSON_SECTIONS)[number];

/** A 5 MB photo as base64. */

/** `get_person`'s welcome entry, for somebody who was sent it. */
async function welcomeOf(memberId: string): Promise<Record<string, unknown>> {
  const { welcomeFollowUps } = await import("./welcome-reminders.js");
  const w = (await welcomeFollowUps([memberId])).get(memberId);
  return w ? { welcome: { sent_on: londonDayKey(new Date(w.sentAt)), reminded_on: w.remindedAt.map((at) => londonDayKey(new Date(at))), set_up: w.setUp } } : {};
}

export function registerPeopleTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;

  /** A person's record as an edit's dry run compares it, counted as opening them. */
  const personNow = async (id: string): Promise<Record<string, unknown>> => {
    const { getMemberForAdmin } = await import("./members.js");
    const r = await getMemberForAdmin(actor, id);
    if (!r) throw new ServiceError("not_found", "No such person.");
    await countPeople(actor, [id]);
    return r;
  };

  /** The sections of a person's record `get_person` was asked for, each read
   *  through the service its tab on the record uses, under its gate. */
  const personSections = async (id: string, sections: readonly PersonSection[]): Promise<Record<string, unknown>> => {
    const out: Record<string, unknown> = {};
    const members = await import("./members.js");
    if (sections.includes("payments")) {
      const payments = await members.paymentsByMemberForAdmin(actor, id);
      out.payments = payments.map((p) => ({ id: p.id, date: p.when, kind: p.type, label: p.label, amount_pennies: p.amountPennies, status: p.status, stripe_ref: p.stripeRef, gift_aid_declared: p.giftAidDeclaredAt }));
    }
    if (sections.includes("staff_notes")) {
      const notes = await members.listNotes(actor, id);
      out.staff_notes = notes.map((n) => ({ id: n.id, when: n.when, author: n.author, body: n.body }));
    }
    if (sections.includes("email_preferences")) {
      const { getMemberMarketing } = await import("./email-prefs.js");
      const prefs = await getMemberMarketing(actor, id);
      out.email_preferences = prefs ? { marketing: prefs.optIn, categories: prefs.categories } : null;
    }
    if (sections.includes("listing")) {
      // The record's Listing screen and its addresses panel, under their gate.
      const { assertCan } = await import("./authz.js");
      assertCan(actor, "person.listing", "read");
      const r = await members.getMemberForAdmin(actor, id);
      const places = await import("./work-locations.js");
      const [locations, placement] = await Promise.all([places.listWorkLocations(id), places.directoryPlacement(id)]);
      out.listing = r && {
        listed: placement.optedIn,
        // Typed names and numbers are the member's words.
        registered_with: "registeredWith" in r ? (r.registeredWith ?? []).map((x) => ({ body: x.body, ...(x.number ? { number: untrusted(x.number) } : {}), ...(x.name ? { name: untrusted(x.name) } : {}) })) : null,
        // Not there at all where UKCP does not run (lib/modules.ts).
        ...(moduleOn("ukcp") ? { ukcp_through_the_sea: "ukcpRegistered" in r ? r.ukcpRegistered : null } : {}),
        member_of: "memberOf" in r ? (r.memberOf ?? []).map((x) => ({ body: x.body, ...(x.name ? { name: untrusted(x.name) } : {}) })) : null,
        about: "bio" in r ? untrusted(r.bio) : null,
        trading_name: "tradingName" in r ? untrusted(r.tradingName) : null,
        websites: "website" in r ? untrusted(r.website) : null,
        languages: "languages" in r ? untrusted(r.languages) : null,
        settings: "settings" in r ? r.settings : null,
        client_types: "clientTypes" in r ? r.clientTypes : null,
        work_types: "workTypes" in r ? r.workTypes : null,
        publishes_own_address: placement.useHome,
        addresses: locations.map((l) => ({ id: l.id, label: untrusted(l.label), address_line: untrusted(l.addressLine), town: untrusted(l.town), postcode: untrusted(l.postcode), access: l.accessFeatures })),
      };
    }
    return out;
  };

  server.registerTool(
    "search_people",
    {
      description: "Find people in Harbour by part of their name or email (at least 2 characters). Returns id, name, email and, when your permissions include Membership, whether they are a current member; up to 20 matches and the total. Several people can share a name: when more than one matches, ask the person which they mean.",
      annotations: READ_ONLY,
      inputSchema: { query: z.string().min(2), limit: z.number().int().min(1).max(20).optional() },
    },
    (args) =>
      screened(caller, "search_people", args, async () => {
        const { lookupPeople } = await import("./people-lookup.js");
        const found = await lookupPeople(actor, args.query, { limit: args.limit ?? 20 });
        await countPeople(actor, found.people.map((p) => p.id));
        return found;
      }),
  );

  server.registerTool(
    "get_person",
    {
      description: `One person's record by id: contact details, membership status (status, tier, renewal or end date, joined) and committee posts (one entry per post, with its group), and for somebody sent the welcome email when it went, when they were reminded and whether they have set up (count_people with welcome counts them), as far as your role may read them. Ask only for the sections the request needs: payments (each payment, newest first), staff_notes, email_preferences, listing (their Find a therapist listing and its addresses, with the ids update_listing takes); one your role or key can't read refuses the call, naming the permission. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { person_id: uuid, sections: z.array(z.enum(PERSON_SECTIONS)).max(PERSON_SECTIONS.length).optional() },
    },
    (args) =>
      screened(caller, "get_person", args, async () => {
        const { getMemberForAdmin } = await import("./members.js");
        const r = await getMemberForAdmin(actor, args.person_id);
        if (!r) throw new ServiceError("not_found", "No such person.");
        return {
          ...pick(r, { id: "id", name: "name", email: "email", member: "member" }),
          membership: pick(r, { displayStatus: "status", tierSlug: "tier", renewalDate: "renewal_date", ends: "ends_on_renewal_date", joined: "joined", filingState: "filing" }),
          contact: contactOf(r),
          ...(can(actor, "person.membership", "read") ? await welcomeOf(args.person_id) : {}),
          // One entry per post held; group is "exec" or "subcommittee".
          ...("committee" in r ? { committee: r.committee.map((c) => ({ post: c.title, group: c.grouping })) } : {}),
          ...("bio" in r ? { bio: untrusted(r.bio) } : {}),
          ...("pronouns" in r ? { pronouns: untrusted(r.pronouns) } : {}),
          ...("accessNeeds" in r ? { access_needs: untrusted(r.accessNeeds) } : {}),
          ...(await personSections(args.person_id, args.sections ?? [])),
        };
      }),
  );

  server.registerTool(
    "person_bookings",
    {
      description: `One person's event history by id, newest first: places booked and attended, with the event and date. Harbour bookings only: tickets bought on the old WordPress site are in the person's payments (get_person with payments). ${EVENT_TITLE_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { person_id: uuid },
    },
    (args) =>
      screened(caller, "person_bookings", args, async () => {
        const { getMemberHistory } = await import("./members.js");
        const history = await getMemberHistory(actor, args.person_id);
        return { bookings: history.filter((h) => h.group === "events").map((h) => ({ date: h.date, kind: h.kind, detail: untrusted(h.detail) })) };
      }),
  );

  server.registerTool(
    "update_contact_details",
    {
      description:
        `Change a person's contact details by id: email (their sign-in address), phone, work email, address, town, postcode or country. Give only the fields to change, but when an address changes send every line of it: an empty string clears a line. A change of email, their sign-in address, is Harbour's alone: refused, saying where in Harbour. The address lines take no link, phone number or hidden character. The address lines come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        person_id: uuid,
        email: z.email().optional(),
        phone: z.string().max(100).optional(),
        work_email: z.string().max(320).optional(),
        address: z.string().max(500).optional(),
        address_line_2: z.string().max(500).optional(),
        town: z.string().max(200).optional(),
        postcode: z.string().max(20).optional(),
        country: z.string().max(100).optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      // 🛑 SET HERE, NEVER BY THE AGENT: whether the town or postcode is the
      // one their Find a therapist listing shows, which keeps the call to Harbour
      // (lib/mcp-tools/people.ts `PUBLIC_ADDRESS`), read again when allowed.
      const flagged = args as Record<string, unknown>;
      delete flagged[PUBLIC_ADDRESS_FLAG];
      if ((args.town !== undefined || args.postcode !== undefined || args.country !== undefined) && (await (await import("./agent-member-changes.js")).addressIsPublic(args.person_id))) flagged[PUBLIC_ADDRESS_FLAG] = true;
      return screened(caller, "update_contact_details", args, async () => {
        const changes = contactUpdateOf(args);
        if (Object.keys(changes).length === 0) throw new ServiceError("invalid", "Name at least one field to change.");
        const { updateMember } = await import("./members.js");
        const r = await updateMember(actor, args.person_id, changes);
        if (!r) throw new ServiceError("not_found", "No such person.");
        return {
          updated: true,
          ...pick(r, { id: "id", name: "name", email: "email" }),
          contact: contactOf(r),
        };
      }, async () => ({ id: args.person_id, changes: changesOf(await personNow(args.person_id), args, CONTACT_ARGS) }),
      // Every address word: a listing may publish it later.
      async () => (await import("./agent-member-changes.js")).assertAddressWords(actor, args.person_id, args));
    },
  );

  server.registerTool(
    "set_directory_listing",
    {
      description:
        "Pause a person's Find a therapist listing by id: listed false takes them off the directory. Resuming is done in Harbour, signed in, on the person's record (harbour_link): listed true is refused. There is no end date: to pause until a date, pause now and tell the person to switch it back on in Harbour on the day. What a listing says is changed with update_listing.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { person_id: uuid, listed: z.boolean(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "set_directory_listing", args, async () => {
        const { updateMember } = await import("./members.js");
        const r = await updateMember(actor, args.person_id, { directoryOptIn: args.listed });
        if (!r) throw new ServiceError("not_found", "No such person.");
        return { updated: true, ...pick(r, { id: "id", name: "name" }), listed: args.listed, harbour_link: `${baseUrl()}/admin/people/${args.person_id}` };
      }, async () => ({ id: args.person_id, changes: changesOf(await personNow(args.person_id), args, { listed: "directoryOptIn" }) })),
  );

  server.registerTool(
    "person_history",
    {
      description:
        "One person's record changes by id, newest first: when, what kind of change, which fields, and who made it (self, staff, key or system). Field names only, never the values before or after. Optionally only those since a day (YYYY-MM-DD).",
      annotations: READ_ONLY,
      inputSchema: { person_id: uuid, since: day.optional() },
    },
    (args) =>
      screened(caller, "person_history", args, async () => {
        const { recordChangeHistory } = await import("./record-history.js");
        const changes = await recordChangeHistory(actor, args.person_id, { since: args.since ? new Date(`${args.since}T00:00:00Z`) : undefined });
        return { person_id: args.person_id, count: changes.length, changes: changes.map((c) => ({ when: c.when, what: c.what, fields: c.fields, by: c.by })) };
      }),
  );

  server.registerTool(
    "export_people_csv",
    {
      description: `A CSV of the people you name by id (name, email, tier, status, renewal date, country), each counted toward the key's people read. The export is recorded in Harbour's activity log. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { person_ids: z.array(uuid).min(1).max(500), dry_run: WRITE_ARGS.dry_run },
    },
    (args) =>
      screened(caller, "export_people_csv", args, async () => {
        const { exportPeople } = await import("./exports.js");
        await countPeople(actor, args.person_ids);
        const out = await exportPeople(actor, args.person_ids);
        return { filename: out.filename, rows: out.count, csv: untrusted(out.csv) };
      }),
  );

  server.registerTool(
    "count_people",
    {
      description:
        `How many people the People list shows under a filter: a number only, never who. Give a saved view's id (saved_views), or a filter in a saved view's shape (${FILTER_SHAPE}). A value outside these is refused. Not by name or email (q): that is search_people's. With neither, everyone in People. Archived records are left out unless filing asks for them, as on the list.`,
      annotations: READ_ONLY,
      inputSchema: {
        view_id: uuid.optional(),
        filter: z
          .object({
            ...Object.fromEntries(LIST_FILTERS.map((k) => [k, z.array(z.string().max(200)).max(200).optional()])),
            attendedWithin: z.string().max(10).optional(),
            place: z.string().min(2).max(100).optional(),
            // Refused below, whatever its shape: a name or email is search_people's.
            q: z.unknown().optional(),
          })
          .strict()
          .optional(),
      },
    },
    (args) =>
      screened(caller, "count_people", args, async () => {
        if (args.view_id && args.filter) throw new ServiceError("invalid", "Give a view_id or a filter, not both.");
        // 🛑 A count by name or email would say whether someone is in People
        // without counting them toward the key's cap: search_people counts.
        // A place is not a name: the search is then the place alone.
        const byName = (f: SavedViewFilter) => f.place == null && typeof f.q === "string" && f.q.trim() !== "";
        if (args.filter?.q !== undefined && args.filter.q !== "") throw new ServiceError("invalid", "count_people doesn't count by name or email: use search_people, which counts the people it finds.");
        const { countPeopleByFilter } = await import("./campaigns-audience.js");
        if (args.view_id) {
          const { listSavedViewsForPeople } = await import("./saved-views.js");
          const view = (await listSavedViewsForPeople(actor)).find((v) => v.id === args.view_id);
          if (!view) throw new ServiceError("not_found", "No such saved view.");
          if (byName(view.filter)) throw new ServiceError("invalid", "count_people doesn't count by name or email: use search_people, which counts the people it finds.");
          return { people: await countPeopleByFilter(actor, view.filter, view) };
        }
        return { people: await countPeopleByFilter(actor, await placedFilter(actor, args.filter ?? {})) };
      }),
  );

  server.registerTool(
    "saved_views",
    {
      description: `The People list's saved views you can see: Harbour's own, the shared ones and your own. Each has its id, name, scope (system, shared or personal) and filter (as JSON); count_people counts one by its id. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "saved_views", args, async () => {
        const { assertSavedViewsAccess, listSavedViews } = await import("./saved-views.js");
        assertSavedViewsAccess(actor);
        const views = await listSavedViews(actor);
        return { views: views.map((v) => ({ id: v.id, name: v.name, kind: v.scope, filter: untrusted(JSON.stringify(v.filter)) })) };
      }),
  );

  server.registerTool(
    "duplicate_groups",
    {
      description: `Possible duplicate records: groups of people sharing an email address or a first and last name, as Harbour's Duplicates screen lists them, with each person's id, name, email, first joined (earliest membership start), last updated, whether it is archived, and town and membership as far as your key covers them. Each group names the record the screen picks as the main record by default (suggested_keep_id, null when it is a tie). Up to 20 groups (limit), and the total; count_only true gives the total alone. Merging is done in Harbour, signed in (harbour_link). ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { limit: z.number().int().min(1).max(20).optional(), count_only: z.boolean().optional() },
    },
    (args) =>
      screened(caller, "duplicate_groups", args, async () => {
        const { findDuplicateGroups } = await import("./member-merge.js");
        const all = await findDuplicateGroups(actor);
        // A count names nobody: counted as none, as a list that names people must count them.
        if (args.count_only) return countPeople(actor, []).then(() => ({ total: all.length, harbour_link: `${baseUrl()}/admin/duplicates` }));
        const groups = all.slice(0, args.limit ?? 20);
        await countPeople(actor, groups.flatMap((g) => g.members.map((m) => m.id)));
        // The screen shows them to every role that reaches it; a key's own
        // grant may still leave them out, as on get_person.
        const hideTown = keyHides(actor, "contact");
        const hideMembership = keyHides(actor, "membership");
        return {
          total: all.length,
          harbour_link: `${baseUrl()}/admin/duplicates`,
          groups: groups.map((g) => ({ kind: g.reason, suggested_keep_id: g.suggestedKeepId, people: g.members.map((m) => ({ id: m.id, name: m.name, archived: m.archived, email: m.email, town: hideTown ? null : m.town, first_joined: m.joined ? new Date(m.joined) : null, last_updated: new Date(m.updatedAt), membership: hideMembership ? null : m.membership })) })),
        };
      }),
  );

  server.registerTool(
    "erasure_requests",
    {
      description: `The erasure requests still open, newest first: whom each is for, when it arrived and how, when it falls due and the days left (negative once overdue), with the totals. A request whose person is already erased but not yet recorded as answered has no person_id. Reviewing and carrying them out is done in Harbour, signed in. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "erasure_requests", args, async () => {
        const { openErasureRequests } = await import("./erasure-requests.js");
        const { byMember, unattached, openCount, overdueCount } = await openErasureRequests(actor);
        const all = [...byMember.values(), ...unattached].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        await countPeople(actor, all.map((r) => r.memberId));
        return {
          open: openCount,
          overdue: overdueCount,
          requests: all.map((r) => ({ id: r.id, person_id: r.memberId, person: r.personLabel, date: r.receivedAt, kind: r.arrivedVia, due_by: r.dueAt, days_left: r.daysLeft, covers: r.covers })),
        };
      }),
  );

  server.registerTool(
    "person_data_export",
    {
      description: `One person's whole record as a JSON file, by id: the same file as "Export this record" on their record, recorded in Harbour's activity log. For answering their request for a copy of their data. dry_run true says what it would run with and reads nothing. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { person_id: uuid, dry_run: WRITE_ARGS.dry_run },
    },
    (args) =>
      screened(caller, "person_data_export", args, async () => {
        const { exportMemberRecord } = await import("./member-export.js");
        const file = await exportMemberRecord(actor, args.person_id);
        if (!file) throw new ServiceError("not_found", "No such person.");
        return { id: args.person_id, filename: file.filename, json: untrusted(file.json) };
      }),
  );

  server.registerTool(
    "request_erasure",
    {
      description: `Log a person's request to have their data erased, by id: the day it arrived (YYYY-MM-DD) and how (${ARRIVAL_ROUTES.map((r) => r.value).join(", ")}). It starts the request only: their record is archived (off Find a therapist and every mailing) at once, or once a live membership has ended, and the month to answer starts; staff review it and carry out the erasure in Harbour. Someone with staff access is refused.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: { person_id: uuid, received_on: day, arrived_via: z.enum(ARRIVAL_ROUTES.map((r) => r.value) as [string, ...string[]]), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "request_erasure", args, async () => {
        const { requestErasureForKey } = await import("./agent-wide-changes.js");
        const done = await requestErasureForKey(actor, args.person_id, args);
        return { logged: true, id: done.id, due_by: done.dueAt, erased: false, harbour_link: `${baseUrl()}/admin/people/${done.id}`, still_to_do_in_harbour: ["Review the request", "Carry out the erasure"] };
      }),
  );

  // ── Phase 2: ordinary writes, each one reversible record ────────────────────

  server.registerTool(
    "create_person",
    {
      description:
        "Add a person to People, as People → Add person does: their name and email, and any contact details (an address is placed on the map by an outside service). A tier (its name, see membership_tiers; not an archived one) gives them a pending membership on manual renewal: they are not a member until they pay, and making it active, or setting its renewal date, is done in Harbour. An email already in People is refused: find them with search_people. No staff role: that is given in Harbour, signed in. They are not listed on Find a therapist or opted in to email: both are theirs to choose.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        name: z.string().min(1).max(200),
        email: z.email(),
        phone: z.string().max(100).optional(),
        work_email: z.string().max(320).optional(),
        address: z.string().max(500).optional(),
        address_line_2: z.string().max(500).optional(),
        town: z.string().max(200).optional(),
        postcode: z.string().max(20).optional(),
        country: z.string().max(100).optional(),
        tier: z.string().min(1).max(100).optional(),
        // Refused below, whatever their shape: a key's membership is pending.
        status: z.unknown().optional(),
        renewal_date: z.unknown().optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "create_person", args, async () => {
        if (args.status !== undefined || args.renewal_date !== undefined) throw new ServiceError("invalid", "A key's tier gives a pending membership: its status and renewal date are set in Harbour, or by their paying.");
        const tierSlug = args.tier ? await tierSlugOf(actor, args.tier) : undefined;
        // 🛑 COUNTED BEFORE IT IS MADE: a key at its hourly cap on people is
        // refused without anyone being created.
        const id = randomUUID();
        await countPeople(actor, [id]);
        const { createMember } = await import("./members.js");
        // 🛑 A KEY'S TIER IS A PENDING MEMBERSHIP, with no renewal date: a
        // live one would be a free membership, and a sign-in to the members'
        // pages, for whatever address the agent was handed. Staff make it
        // active in Harbour, or the person does by paying.
        await createMember(actor, { name: args.name, email: args.email, ...contactUpdateOf(args), ...(tierSlug ? { tierSlug, status: "pending" } : {}) }, { id });
        const { noteKeyCreated } = await import("./api-key-guard.js");
        await noteKeyCreated(caller.key.id, mcpToolRequest("create_person", args).path, id);
        return { created: true, id, name: args.name, email: args.email, membership: tierSlug ? "pending" : null, harbour_link: `${baseUrl()}/admin/people/${id}` };
      }, undefined, async () => {
        // The name and address words, as every later change to them is checked.
        const words = await import("./agent-member-changes.js");
        await words.assertKeyName(actor, null, args);
        await words.assertAddressWords(actor, null, args);
      }),
  );

  server.registerTool(
    "update_person",
    {
      description: `Change a person's name, legal name (only where a form needs it: Gift Aid, HMRC, UKCP), pronouns or access needs, by id. Give only the fields to change; an empty string clears the legal name, pronouns or access needs. Contact details are update_contact_details's. The fields come back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        person_id: uuid,
        name: z.string().min(1).max(200).optional(),
        legal_name: z.string().max(200).optional(),
        pronouns: z.string().max(100).optional(),
        access_needs: z.string().max(2000).optional(),
        ...WRITE_ARGS,
      },
    },
    async (args) => {
      return screened(
        caller,
        "update_person",
        args,
        async () => {
          const changes = personUpdateOf(args);
          if (Object.keys(changes).length === 0) throw new ServiceError("invalid", "Name at least one field to change.");
          const { updateMember } = await import("./members.js");
          const r = await updateMember(actor, args.person_id, changes);
          if (!r) throw new ServiceError("not_found", "No such person.");
          return {
            updated: true,
            ...pick(r, { id: "id", name: "name" }),
            ...("legalName" in r ? { legal_name: untrusted(r.legalName) } : {}),
            ...("pronouns" in r ? { pronouns: untrusted(r.pronouns) } : {}),
            ...("accessNeeds" in r ? { access_needs: untrusted(r.accessNeeds) } : {}),
          };
        },
        async () => ({ id: args.person_id, changes: changesOf(await personNow(args.person_id), args, PERSON_ARGS) }),
        // Every name: a listing may show it later.
        async () => (await import("./agent-member-changes.js")).assertKeyName(actor, args.person_id, args),
      );
    },
  );

  server.registerTool(
    "add_staff_note",
    {
      description: `Add a staff note to a person's record, by id, as their record's Notes does: staff see it, the person never does. It is signed with the key's owner and the key. Deleting a note is done in Harbour. The note comes back as {"${UNTRUSTED}": ...}.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: { person_id: uuid, note: z.string().min(1).max(5000), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "add_staff_note", args, async () => {
        const { addNote } = await import("./members.js");
        const note = await addNote(actor, args.person_id, args.note, `${caller.key.ownerName} via key ${caller.key.name}`);
        if (!note) throw new ServiceError("invalid", "A note needs some words.");
        return { added: true, id: note.id, person_id: args.person_id, when: note.when, author: note.author, note: untrusted(note.body), harbour_link: `${baseUrl()}/admin/people/${args.person_id}` };
      }),
  );

  server.registerTool(
    "save_view",
    {
      description:
        `Save a People view for the key's owner alone: its name and filter (${FILTER_SHAPE}; and q, the People search: part of a name or email, and also of a town, postcode or practice for a role that reads contact details). A place (a UK postcode or place, for a role that reads contact details) is the People map's search near it, in place of q. A filter on something their list can't show is refused. Or delete one of the owner's own views by its id (delete_view_id); one a scheduled email sends to is kept. Shared views are made and deleted in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        name: z.string().min(1).max(100).optional(),
        filter: z
          .object({
            ...Object.fromEntries(LIST_FILTERS.map((k) => [k, z.array(z.string().max(200)).max(200).optional()])),
            attendedWithin: z.string().max(10).optional(),
            q: z.string().max(200).optional(),
            place: z.string().min(2).max(100).optional(),
          })
          .strict()
          .optional(),
        delete_view_id: uuid.optional(),
        // Refused below: a shared view is made in Harbour.
        shared: z.unknown().optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "save_view", args, async () => {
        if (args.shared !== undefined) throw new ServiceError("invalid", "A key saves views for its owner alone: shared views are made in Harbour.");
        const views = await import("./saved-views.js");
        if (args.delete_view_id) {
          if (args.name || args.filter) throw new ServiceError("invalid", "Give delete_view_id alone, or a name and filter to save.");
          // Only the owner's own: a shared view is every sender's audience.
          views.assertSavedViewsAccess(actor);
          const mine = (await views.listSavedViews(actor)).some((v) => v.id === args.delete_view_id && v.mine);
          if (!mine) throw new ServiceError("not_found", "No such view of your own. Shared views are deleted in Harbour.");
          const gone = await views.deleteSavedView(actor, args.delete_view_id);
          if (!gone) throw new ServiceError("not_found", "No such view, or not one you can delete.");
          return { deleted: true, id: args.delete_view_id };
        }
        if (!args.name || !args.filter) throw new ServiceError("invalid", "Give a name and a filter to save, or delete_view_id.");
        const view = await views.createSavedView(actor, { name: args.name, filter: await placedFilter(actor, args.filter), scope: "personal" });
        if (!view) throw new ServiceError("invalid", "The view wasn't saved.");
        return { saved: true, id: view.id, name: view.name, kind: view.scope, harbour_link: `${baseUrl()}/admin/people` };
      }),
  );

  // ── Phase 3a: each can't be undone ────────────────────────────────────

  server.registerTool(
    "merge_people",
    {
      description: `Merge a record nobody uses into another record of the same person. Two used records are merged on the Duplicates screen, signed in. A record with staff access is refused. It can't be undone. ${UNTRUSTED_NOTE}`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: { keep_id: uuid, merge_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "merge_people", args, async () => {
        const { mergeForKey } = await import("./agent-people-changes.js");
        const done = await mergeForKey(actor, args.merge_id, args);
        return { merged: true, id: done.keep.id, name: done.keep.name, harbour_link: `${baseUrl()}/admin/people/${done.keep.id}` };
      }),
  );

  server.registerTool(
    "archive_person",
    {
      description: `Archive a person's record, or reinstate an archived one, by id, as their record's Archive and Reinstate do. Archiving takes them off Find a therapist and out of every mailing and stops their sign-in; reinstating lets them sign in again, and never turns their emails or listing back on. Someone with a live membership or a join in flight, and a record with staff access, are refused. Erasing a record is done in Harbour, signed in.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { person_id: uuid, action: z.enum(["archive", "reinstate"]), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "archive_person", args, async () => {
        const { filingForKey } = await import("./agent-people-changes.js");
        const done = await filingForKey(actor, args.person_id, args);
        return { updated: true, id: done.person.id, name: done.person.name, filing: done.action === "archive" ? "archived" : "reinstated", harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  // ── Phase 3a: one person each ─────────────────────────────────────────

  server.registerTool(
    "set_membership_dates",
    {
      description: `Set a person's membership status (pending, active, lapsed or cancelled) or renewal date (YYYY-MM-DD, the day it falls due), by id, as their record's Membership panel does. Nothing is charged or refunded now; the date sets going the renewal emails and, if nobody renews, the lapse 30 days after it. A key sets only a date still to come, and never on a membership Stripe renews by card (Stripe sets it; ending one is turn_off_auto_renewal). A tier is changed with change_membership_tier.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { person_id: uuid, status: z.enum(["pending", "active", "lapsed", "cancelled"]).optional(), renewal_date: day.optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "set_membership_dates", args, async () => {
        const { membershipDatesForKey } = await import("./agent-member-changes.js");
        const done = await membershipDatesForKey(actor, args.person_id, args);
        return { updated: true, id: done.person.id, name: done.person.name, status: done.status, renewal_date: done.renewal, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  const place = { label: z.string().max(200).optional(), address_line: z.string().max(200).optional(), town: z.string().max(200).optional(), postcode: z.string().max(20).optional(), access: z.array(z.enum(ACCESS_OPTIONS as [string, ...string[]])).max(ACCESS_OPTIONS.length).optional() };
  server.registerTool(
    "update_listing",
    {
      description: `Change a person's Find a therapist listing by id, as their record's Listing screen and addresses panel do: only what is given. registered_with (the whole list, each {body, number?}: ${REGISTERS.map((r) => r.key).join(", ")}, or ${ANOTHER_REGISTER} with a name; UKCP through the ${ORG_SHORT_NAME} stays whatever is sent), member_of (the whole list, each {body}: ${MEMBERSHIP_BODIES.map((m) => m.key).join(", ")}, or ${OTHER_MEMBERSHIP} with a name; [] for none), about (their own description, at most 2,000 characters), trading_name, websites (one per line), languages (a comma list), settings (${SETTING_OPTIONS.join(", ")}), client_types (${CLIENT_TYPE_OPTIONS.join(", ")}), work_types (${WORK_TYPE_OPTIONS.join(", ")}); add_locations, change_locations (by the ids in get_person's listing section), remove_location_ids, and publish_own_address. An address needs a UK postcode or a town, and Find a therapist shows only its district. No link but in websites. Listing someone, their photo and their institutions are done in Harbour, signed in. A change that leaves a listed person nowhere to be found is refused.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        person_id: uuid,
        registered_with: z.array(z.strictObject({ body: z.string().max(20), number: z.string().max(REGISTER_NUMBER_MAX).optional(), name: z.string().max(BODY_NAME_MAX).optional() })).max(REGISTERS.length + 1).optional(),
        member_of: z.array(z.strictObject({ body: z.string().max(20), name: z.string().max(BODY_NAME_MAX).optional() })).max(MEMBERSHIP_BODIES.length + 1).optional(),
        about: z.string().max(2_000).optional(),
        trading_name: z.string().max(200).optional(),
        websites: z.string().max(1_000).optional(),
        languages: z.string().max(400).optional(),
        settings: z.array(z.string().max(50)).max(10).optional(),
        client_types: z.array(z.string().max(100)).max(20).optional(),
        work_types: z.array(z.string().max(100)).max(20).optional(),
        add_locations: z.array(z.strictObject(place)).max(MAX_WORK_LOCATIONS).optional(),
        change_locations: z.array(z.strictObject({ id: uuid, ...place })).max(MAX_WORK_LOCATIONS).optional(),
        remove_location_ids: z.array(uuid).max(MAX_WORK_LOCATIONS).optional(),
        publish_own_address: z.boolean().optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "update_listing", args, async () => {
        const { listingForKey } = await import("./agent-member-changes.js");
        const done = await listingForKey(actor, args.person_id, args);
        return { updated: true, id: done.person.id, name: done.person.name, listed: done.listed, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "unsubscribe_person",
    {
      description: `Opt a person out of the Society's mailings by id, as their record's Email preferences do: from "all", or one kind (${MEMBER_EMAIL_CATEGORIES.map((c) => c.key).join(", ")}). Renewals, receipts and emails about their own bookings still reach them. Only ever out: opting back in is the person's own, from their account page or any email's preferences link.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { person_id: uuid, from: z.enum(["all", ...MEMBER_EMAIL_CATEGORIES.map((c) => c.key)] as [string, ...string[]]), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "unsubscribe_person", args, async () => {
        const { optOutForKey } = await import("./agent-member-changes.js");
        const done = await optOutForKey(actor, args.person_id, args);
        return { opted_out: true, id: done.person.id, name: done.person.name, from: done.from, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "message_person",
    {
      description: `Email one person by id, as their record's Email them does: from one of the Society's mailboxes (${EMAIL_SENDERS.map((s) => s.address).join(", ")}), where replies go, signed with the key owner's name and logged on their record. A subject and a message of at most 4,000 characters, plain text with no links, web addresses or phone numbers.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { person_id: uuid, from: z.enum(EMAIL_SENDERS.map((s) => s.address) as [string, ...string[]]), subject: z.string().min(1).max(150), message: z.string().min(1).max(4_000), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "message_person", args, async () => {
        const { messageForKey } = await import("./agent-member-changes.js");
        const done = await messageForKey(actor, args.person_id, args);
        return { sent: true, id: done.person.id, name: done.person.name, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "send_sign_in_link",
    {
      description: "Email a member a link to set or reset their password, to the address on file, as their record's Send password reset link does. You never see the link: the answer says where it went (masked) and when it expires. One per member in ten minutes, and 20 a day for a key. For a member to whom a welcome or reset has gone astray; ask them to check their junk folder.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: { person_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(
        caller,
        "send_sign_in_link",
        args,
        async () => {
          const { signInLinkForKey } = await import("./agent-sign-in-link.js");
          const done = await signInLinkForKey(actor, args.person_id);
          return { sent: true, id: done.person.id, name: done.person.name, sent_to: done.sentTo, link_expires: done.expiresAt.toISOString(), harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
        },
        async () => (await import("./agent-sign-in-link.js")).signInLinkPreview(actor, args.person_id),
      ),
  );

  // ── Phase 3b: one person each (services/agent-people-records.ts) ──────

  server.registerTool(
    "delete_staff_note",
    {
      description: "Delete one staff note from a person's record, by the person's id and the note's id (from get_person's staff_notes), as their record's Notes does. It can't be undone.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { person_id: uuid, note_id: uuid, ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "delete_staff_note", args, async () => {
        const { noteDeleteForKey } = await import("./agent-people-records.js");
        const done = await noteDeleteForKey(actor, args.person_id, args);
        return { deleted: true, note_id: done.noteId, person_id: done.person.id, name: done.person.name, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "set_ukcp_registration",
    {
      description:
        `Set a person's UKCP register details, by id, as their record's UKCP panel does; only the fields given: registered (registered with UKCP through the ${ORG_SHORT_NAME}, which offers them the yearly UKCP renewal on their account), first_registered (YYYY-MM-DD as UKCP holds it, not in the future; null clears it), which sets their five-year re-accreditation years, and round (june or october), which sets their renewal dates. A renewal they can still change follows the round and kind, and an unpaid one takes its kind's fee; one already sent in keeps its own. A change that would make an open five-year renewal annual is made in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { person_id: uuid, registered: z.boolean().optional(), first_registered: day.nullable().optional(), round: z.enum(["june", "october"]).optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "set_ukcp_registration", args, async () => {
        const { ukcpRegisterForKey } = await import("./agent-people-records.js");
        const done = await ukcpRegisterForKey(actor, args.person_id, args);
        return { changed: true, id: done.person.id, name: done.person.name, registered: done.registered, first_registered: done.first, round: done.round, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "add_person_photo",
    {
      description: `Add a person's photo by id: kind profile (their record, Find a therapist and the committee page) or speaker (what an event they speak at or host shows). Only where they have none: replace_person_photo changes one they have. The photo: upload_id, after upload_link with for person_photo or speaker_photo and record_id the person, or content_base64 with content_type. ${INLINE_NOTE} JPEG, PNG or WebP, 5 MB and 50 megapixels at most; it is resized. The key's owner can undo it in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        person_id: uuid,
        kind: z.enum(PHOTO_KINDS),
        upload_id: uuid.optional(),
        content_base64: z.string().min(1).max(INLINE_BASE64_MAX).optional(),
        content_type: z.string().max(100).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "add_person_photo", args, async () => {
        const { addPersonPhoto } = await import("./agent-uploads.js");
        return addPersonPhoto(actor, caller.key.id, args);
      }, async () => {
        const { personPhotoCheck } = await import("./agent-uploads.js");
        return personPhotoCheck(actor, caller.key.id, args);
      }),
  );

  server.registerTool(
    "replace_person_photo",
    {
      description: `Replace a person's photo by id: kind profile or speaker, as add_person_photo. The photo: upload_id, after upload_link with for person_photo or speaker_photo and record_id the person, or content_base64 with content_type. ${INLINE_NOTE} JPEG, PNG or WebP, 5 MB and 50 megapixels at most; it is resized. The old photo is kept in the bin for ${BIN_DAYS} days, and the key's owner can undo the change in Harbour. Copying a profile photo to the speaker photo is done in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        person_id: uuid,
        kind: z.enum(PHOTO_KINDS),
        upload_id: uuid.optional(),
        content_base64: z.string().min(1).max(INLINE_BASE64_MAX).optional(),
        content_type: z.string().max(100).optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "replace_person_photo", args, async () => {
        const { replacePersonPhoto } = await import("./agent-uploads.js");
        return replacePersonPhoto(actor, caller.key.id, args);
      }, async () => {
        const { personPhotoCheck } = await import("./agent-uploads.js");
        return personPhotoCheck(actor, caller.key.id, args, "one");
      }),
  );

  server.registerTool(
    "remove_person_photo",
    {
      description: `Remove a person's photo by id: kind profile or speaker. It goes from the site at once and is kept in the bin for ${BIN_DAYS} days; the key's owner can undo it in Harbour.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { person_id: uuid, kind: z.enum(PHOTO_KINDS), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "remove_person_photo", args, async () => {
        const { removePersonPhoto } = await import("./agent-uploads.js");
        return removePersonPhoto(actor, args);
      }, async () => {
        const { removePhotoCheck } = await import("./agent-uploads.js");
        return removePhotoCheck(actor, args);
      }),
  );
}

/**
 * A filter as the People screen saves it: a `place` typed as text is looked up
 * as the People map's box looks it up (`findMapPlace`, which needs contact
 * details), and becomes the search, its text in q as the screen keeps it.
 */
async function placedFilter(actor: McpCaller["actor"], filter: Record<string, unknown>): Promise<SavedViewFilter> {
  // 🛑 PEOPLE FIRST: a wrong tier's error lists every tier, archived ones too.
  assertCan(actor, "people.list", "read");
  const { place, ...rest } = (await canonicalFilter(filter)) as Record<string, unknown> & { place?: string };
  if (place === undefined) return rest as SavedViewFilter;
  const q = typeof rest.q === "string" ? rest.q.trim() : "";
  if (q !== "" && q.toLowerCase() !== place.trim().toLowerCase()) throw new ServiceError("invalid", "Give q or place, not both.");
  const { findMapPlace } = await import("./people-map-place.js");
  const found = await findMapPlace(actor, place);
  if (!found) throw new ServiceError("invalid", "That isn't a postcode or place Harbour can find.");
  return { ...rest, q: found.q, place: found } as SavedViewFilter;
}

/** A tier in use (never an archived one), by its name or slug, as
 *  membership_tiers lists them. */
async function tierSlugOf(actor: McpCaller["actor"], value: string): Promise<string> {
  const key = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const { listAdminTiers } = await import("./membership-tiers.js");
  const tiers = (await listAdminTiers(actor)).filter((t) => t.archivedAt === null);
  const found = tiers.find((t) => t.slug === key(value) || key(t.name) === key(value));
  if (!found) throw new ServiceError("invalid", `No tier in use is called that. The tiers: ${tiers.map((t) => t.name).join(", ")}.`);
  return found.slug;
}

/** A filter's values as a saved view stores them: each closed value in its
 *  stored spelling, whatever case it came in, and each tier by its slug, from
 *  its name, slug or id. One Harbour doesn't know is refused, naming the ones
 *  it does: stored, it would match nobody, and silently. */
async function canonicalFilter(filter: Record<string, unknown>): Promise<Record<string, unknown>> {
  const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const pickOne = (key: string, value: string, allowed: readonly string[], shown = allowed.join(", ")): string => {
    const found = allowed.find((a) => fold(a) === fold(value));
    if (found === undefined) throw new ServiceError("invalid", `${key} has no value "${value.slice(0, 60)}". It takes: ${shown}.`);
    return found;
  };
  const out: Record<string, unknown> = { ...filter };
  for (const [key, allowed] of Object.entries(FILTER_VALUES)) {
    const v = filter[key];
    if (Array.isArray(v)) out[key] = v.map((x) => pickOne(key, String(x), allowed));
  }
  if (typeof filter.attendedWithin === "string") out.attendedWithin = pickOne("attendedWithin", filter.attendedWithin, ATTENDED_WITHIN, `${ATTENDED_WITHIN.filter(Boolean).join(", ")}, or "" for ever`);
  if (Array.isArray(filter.tiers) && filter.tiers.length > 0) {
    const { tierNames } = await import("./membership.js");
    const tiers = await tierNames();
    out.tiers = filter.tiers.map((x) => {
      const t = tiers.find((t) => t.id === String(x).trim() || t.slug === fold(String(x)) || fold(t.name) === fold(String(x)));
      if (!t) throw new ServiceError("invalid", `tiers has no tier "${String(x).slice(0, 60)}". The tiers: ${tiers.map((t) => `${t.name} (${t.slug})`).join(", ")}.`);
      return t.slug;
    });
  }
  return out;
}

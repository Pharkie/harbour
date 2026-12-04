import { contactUpdateOf } from "../lib/mcp-tools.js";
import { personUpdateOf, PUBLIC_ADDRESS_FLAG } from "../lib/mcp-tools/people.js";
import type { HoldEntry } from "./agent-holds.js";

// People's held tools (lib/mcp-tools/people.ts): the check made before every
// call and its dry run (services/agent-holds.ts).

export const PEOPLE_HOLDS: Record<string, HoldEntry> = {
  // A sign-in email change: the key's permissions, the address rule, the staff guard.
  // Or the town and postcode a Find a therapist listing shows (`PUBLIC_ADDRESS`):
  // the address words checked as the key's, and the owner sees them.
  "/api/mcp/tools/update_contact_details/[id]": {
    check: async (actor, id, body) => {
      await (await import("./members.js")).assertKeyMayChangeMember(actor, id, contactUpdateOf(body));
      if (body[PUBLIC_ADDRESS_FLAG] === true) await (await import("./agent-member-changes.js")).assertPublicAddress(actor, id, body);
    },
  },
  // A name on the website (lib/mcp-tools/people.ts `PUBLIC_NAME`): the key's
  // permissions for every field sent, then the owner sees both names and where.
  "/api/mcp/tools/update_person/[id]": {
    check: async (actor, id, body) => {
      await (await import("./members.js")).assertKeyMayChangeMember(actor, id, personUpdateOf(body));
      await (await import("./agent-member-changes.js")).assertKeyName(actor, id, body);
    },
  },
  "/api/mcp/tools/export_people_csv": {
    check: async (actor) => (await import("./authz.js")).assertSection(actor, "people", "write"),
  },
  // Phase C (services/agent-wide-changes.ts).
  "/api/mcp/tools/request_erasure/[id]": {
    // True whether the record is archived at once, later or already (the facts say which).
    check: async (actor, id, body) => (await import("./agent-wide-changes.js")).assertErasureRequest(actor, id, body),
  },
  // Phase 3a (services/agent-people-changes.ts): both can't be undone.
  "/api/mcp/tools/merge_people/[id]": {
    check: async (actor, id, body) => (await import("./agent-people-changes.js")).assertMerge(actor, id, body),
  },
  "/api/mcp/tools/archive_person/[id]": {
    check: async (actor, id, body) => (await import("./agent-people-changes.js")).assertFiling(actor, id, body),
  },
  // Phase 3a, one person each (services/agent-member-changes.ts).
  "/api/mcp/tools/set_membership_dates/[id]": {
    check: async (actor, id, body) => (await import("./agent-member-changes.js")).assertMembershipDates(actor, id, body),
  },
  "/api/mcp/tools/update_listing/[id]": {
    check: async (actor, id, body) => (await import("./agent-member-changes.js")).assertListing(actor, id, body),
  },
  "/api/mcp/tools/unsubscribe_person/[id]": {
    check: async (actor, id, body) => (await import("./agent-member-changes.js")).assertOptOut(actor, id, body),
  },
  "/api/mcp/tools/message_person/[id]": {
    check: async (actor, id, body) => (await import("./agent-member-changes.js")).assertMessage(actor, id, body),
  },
  "/api/mcp/tools/send_sign_in_link/[id]": {
    check: async (actor, id) => {
      await (await import("./agent-sign-in-link.js")).assertSignInLink(actor, id);
    },
  },
  // Phase 3b, one person each (services/agent-people-records.ts).
  "/api/mcp/tools/delete_staff_note/[id]": {
    check: async (actor, id, body) => (await import("./agent-people-records.js")).assertNoteDelete(actor, id, body),
  },
  "/api/mcp/tools/set_ukcp_registration/[id]": {
    check: async (actor, id, body) => (await import("./agent-people-records.js")).assertUkcpRegister(actor, id, body),
  },
};

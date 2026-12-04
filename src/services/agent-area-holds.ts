import { EMAILS_HOLDS } from "./agent-emails-holds.js";
import { EVENTS_HOLDS } from "./agent-events-holds.js";
import type { HoldEntry } from "./agent-holds.js";
import { JOURNAL_HOLDS } from "./agent-journal-holds.js";
import { MEMBERSHIP_HOLDS } from "./agent-membership-holds.js";
import { ORGANISATION_HOLDS } from "./agent-organisation-holds.js";
import { PEOPLE_HOLDS } from "./agent-people-holds.js";
import { REPORTS_HOLDS } from "./agent-reports-holds.js";
import { WEBSITE_HOLDS } from "./agent-website-holds.js";

// Every area's held tools (services/agent-<area>-holds.ts), by route: the
// check before the hold and what the owner reads (services/agent-holds.ts).
// tests/unit/mcp-tools.test.ts fails when two areas name the same route.

export const AREA_HOLDS: Record<string, Record<string, HoldEntry>> = {
  people: PEOPLE_HOLDS,
  membership: MEMBERSHIP_HOLDS,
  events: EVENTS_HOLDS,
  website: WEBSITE_HOLDS,
  journal: JOURNAL_HOLDS,
  emails: EMAILS_HOLDS,
  reports: REPORTS_HOLDS,
  organisation: ORGANISATION_HOLDS,
};

export const AGENT_HOLDS: Record<string, HoldEntry> = Object.assign({}, ...Object.values(AREA_HOLDS));

// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleReaches, STAFF_ROLES } from "../../src/lib/capabilities";
import { canOpenSystemEmail } from "../../src/lib/system-email-templates";
import { assertSuperadmin, type Actor } from "../../src/services/authz";

// 🛑 A LINK IS DRAWN ONLY FOR SOMEBODY IT WILL NOT REFUSE.
//
// An issue's Scheduled emails are open to a Journal admin, and an event's
// reminders to an Events admin and a Conference organiser. A template's page is
// superadmin's alone and a campaign opens only with Emails, so a "Wording" or
// "View" link drawn for those roles is a click that lands on a refusal.
//
// The first block holds the predicate to the REAL gates, called as the service
// calls them, for every role there is: a role granted the page later, or a
// gate narrowed, fails here rather than on somebody's screen. The rest render
// the two screens as each role and look for the links.

const allows = (gate: () => void): boolean => {
  try {
    gate();
    return true;
  } catch {
    return false;
  }
};
const actorOf = (role: string): Actor => ({ id: "00000000-0000-0000-0000-000000000001", role }) as Actor;

describe("canOpenSystemEmail agrees with the gates a template's page sits behind", () => {
  for (const role of [...STAFF_ROLES, "member"]) {
    it(role, () => {
      const a = actorOf(role);
      // The route: AdminApp's Layout sends a role that does not reach Emails
      // away from `/emails/...`. The service: services/system-emails.ts reads
      // every template through assertSuperadmin.
      const route = roleReaches({ role }, "emails");
      const service = allows(() => assertSuperadmin(a));
      expect(canOpenSystemEmail({ role })).toBe(route && service);
    });
  }
});

// ── The screens ─────────────────────────────────────────────────────────────

const ISSUE = "11111111-1111-1111-1111-111111111111";
const EVENT = "22222222-2222-2222-2222-222222222222";

const call = (over: Record<string, unknown>) => ({
  id: "33333333-3333-3333-3333-333333333333",
  template: "call",
  templateLabel: "Call for contributions",
  offsetDays: 84,
  offsetLabel: "12 weeks before",
  audienceLabel: "Active members",
  sendAt: "2027-01-06T09:00:00Z",
  sendAtDate: "2027-01-06",
  dateSetByHand: false,
  sentAt: null,
  recipientCount: 600,
  status: "scheduled",
  scheduledByName: "Ed Itor",
  campaignId: "44444444-4444-4444-4444-444444444444",
  ...over,
});

const RESPONSES: Record<string, unknown> = {
  [`/api/journal/issues/${ISSUE}/calls`]: {
    calls: [
      call({}),
      call({ id: "55555555-5555-5555-5555-555555555555", status: "sent", sentAt: "2026-09-01T09:00:00Z", campaignId: "66666666-6666-6666-6666-666666666666" }),
    ],
    audiences: [{ key: "view:1", kind: "view", name: "Active members", scope: "system", count: 600 }],
    nextIssue: { show: false, issueId: null, label: "" },
  },
  [`/api/events/${EVENT}/reminders`]: {
    reminders: [],
    eventStartsAt: "2027-01-06T18:00:00Z",
    attend: { enabled: true, status: "scheduled", sendAt: "2027-01-05T18:00:00Z", sentAt: null, recipientCount: 0, bookedCount: 3, locked: false },
  },
  "/api/events/reminder-audiences": { audiences: [] },
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body = RESPONSES[String(url)];
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
    }),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

async function render(ui: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<MemoryRouter>{ui}</MemoryRouter>);
  });
  // Let the fetches land and the lists draw.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

const links = (name: string) => [...document.querySelectorAll("a")].filter((a) => a.textContent?.trim() === name);

const { IssueCalls } = await import("../../src/admin/IssueCalls");
const { EventReminders } = await import("../../src/admin/EventReminders");

describe("an issue's Scheduled emails", () => {
  it("draws no Wording or View link for a Journal admin", async () => {
    await render(<IssueCalls issueId={ISSUE} submissionsCloseDate="2027-03-31" roles="journal_admin" />);
    // Drawn at all: the rows are there, only the links are not.
    expect(document.body.textContent).toContain("Email 2");
    expect(links("Wording")).toHaveLength(0);
    expect(links("View")).toHaveLength(0);
  });

  it("draws both for a superadmin, who can open them", async () => {
    await render(<IssueCalls issueId={ISSUE} submissionsCloseDate="2027-03-31" roles="superadmin" />);
    expect(links("Wording")).toHaveLength(1);
    expect(links("View")).toHaveLength(1);
  });
});

describe("an event's reminders", () => {
  for (const role of ["events_admin", "conference_organiser"] as const) {
    it(`draws no Wording link for ${role}`, async () => {
      await render(<EventReminders eventId={EVENT} online={false} roles={role} />);
      expect(document.body.textContent).toContain("Reminders for attendees");
      expect(links("Wording")).toHaveLength(0);
    });
  }

  it("draws both for a superadmin", async () => {
    await render(<EventReminders eventId={EVENT} online={false} roles="superadmin" />);
    expect(links("Wording")).toHaveLength(2);
  });
});
